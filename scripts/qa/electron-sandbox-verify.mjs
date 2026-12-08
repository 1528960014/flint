#!/usr/bin/env node
/**
 * Flint Electron + flint-daemon Hermetic Sandbox Automated Verification Suite
 *
 * Zero external npm dependencies (uses Node 22+ built-in fetch & WebSocket CDP).
 * Safe by design: ALWAYS runs in an isolated temporary sandbox directory with
 * dedicated FLINT_DATA_DIR / FLINT_CONFIG_PATH / FLINT_HOME_DIR / Electron
 * --user-data-dir so it NEVER touches the user's real sessions or settings.
 *
 * Designed for AI-driven QA & self-healing loops:
 *   1. Layer 1 (daemon): launches real `flint-daemon` over NDJSON stdio and
 *      verifies P0/P1 data-safety, session, ACP, queue, SSH, worktree, and
 *      honest-contract invariants.
 *   2. Layer 2 (electron): launches real Electron with `--remote-debugging-port`,
 *      connects via CDP WebSocket, verifies full web-ui hydration + preload IPC
 *      round-trips + sidebar & ACP history rendering + zero uncaught exceptions,
 *      and captures PNG screenshots for multimodal AI visual inspection.
 *   3. Emits machine-readable `report.json`, human/AI-readable `REPORT.md`, and
 *      screenshots under `--out-dir` (default: `<sandbox>/report`).
 *
 * Usage:
 *   node scripts/qa/electron-sandbox-verify.mjs [options]
 *     --suite all|daemon|electron   Which layers to run (default: all)
 *     --daemon-bin <path>           Explicit flint-daemon executable path
 *     --out-dir <path>              Directory for report.json, REPORT.md & PNGs
 *     --keep-sandbox                Preserve temp sandbox directory after exit
 *     --skip-electron-build         Do not run `npm run build` in src/apps/electron
 *     --headless                    Run Electron window minimized/offscreen-friendly
 *     --timeout-ms <ms>             Per-step timeout (default: 45000)
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ELECTRON_DIR = path.join(REPO_ROOT, 'src', 'apps', 'electron');
// Vite's desktop build writes to the repository-root dist/ (see src/web-ui/vite.config.ts).
const WEB_UI_DIST = path.join(REPO_ROOT, 'dist', 'index.html');
const IS_WIN = process.platform === 'win32';
const DAEMON_EXE_NAME = IS_WIN ? 'flint-daemon.exe' : 'flint-daemon';

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    suite: 'all',
    daemonBin: '',
    outDir: '',
    keepSandbox: false,
    skipElectronBuild: false,
    headless: false,
    timeoutMs: 45_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suite' && argv[i + 1]) {
      opts.suite = argv[++i];
    } else if (arg === '--daemon-bin' && argv[i + 1]) {
      opts.daemonBin = argv[++i];
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i];
    } else if (arg === '--keep-sandbox') {
      opts.keepSandbox = true;
    } else if (arg === '--skip-electron-build') {
      opts.skipElectronBuild = true;
    } else if (arg === '--headless') {
      opts.headless = true;
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      opts.timeoutMs = Math.max(5_000, Number(argv[++i]) || 45_000);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/qa/electron-sandbox-verify.mjs [options]',
          '  --suite all|daemon|electron   Select verification layers (default: all)',
          '  --daemon-bin <path>           Explicit flint-daemon(.exe) path',
          '  --out-dir <path>              Output directory for report.json, REPORT.md & screenshots',
          '  --keep-sandbox                Do not delete temporary sandbox root after exit',
          '  --skip-electron-build         Skip rebuilding src/apps/electron/dist',
          '  --headless                    Launch Electron window offscreen/background-friendly',
          '  --timeout-ms <ms>             Per-step timeout in ms (default: 45000)',
        ].join('\n'),
      );
      process.exit(0);
    }
  }
  if (!['all', 'daemon', 'electron'].includes(opts.suite)) {
    throw new Error(`Invalid --suite value '${opts.suite}'; expected all|daemon|electron`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Binary & environment resolution
// ---------------------------------------------------------------------------

function resolveDaemonBinary(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(path.resolve(explicitPath));
  if (process.env.FLINT_DAEMON_BIN) candidates.push(path.resolve(process.env.FLINT_DAEMON_BIN));
  candidates.push(path.join(ELECTRON_DIR, 'dist', 'bin', DAEMON_EXE_NAME));
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(path.join(process.env.CARGO_TARGET_DIR, 'release', DAEMON_EXE_NAME));
    candidates.push(path.join(process.env.CARGO_TARGET_DIR, 'debug', DAEMON_EXE_NAME));
  }
  if (IS_WIN) {
    candidates.push(path.join('E:\\DevCache\\cargo-target\\release', DAEMON_EXE_NAME));
    candidates.push(path.join('E:\\DevCache\\cargo-target\\debug', DAEMON_EXE_NAME));
  }
  candidates.push(path.join(REPO_ROOT, 'target', 'release', DAEMON_EXE_NAME));
  candidates.push(path.join(REPO_ROOT, 'target', 'debug', DAEMON_EXE_NAME));

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate compiled ${DAEMON_EXE_NAME}. Checked:\n${candidates.map(c => `  - ${c}`).join('\n')}\nBuild it or pass --daemon-bin <path>.`,
  );
}

function resolveElectronBinary() {
  const bin = IS_WIN
    ? path.join(ELECTRON_DIR, 'node_modules', 'electron', 'dist', 'electron.exe')
    : process.platform === 'darwin'
      ? path.join(
          ELECTRON_DIR,
          'node_modules',
          'electron',
          'dist',
          'Electron.app',
          'Contents',
          'MacOS',
          'Electron',
        )
      : path.join(ELECTRON_DIR, 'node_modules', 'electron', 'dist', 'electron');
  if (!fs.existsSync(bin)) {
    throw new Error(
      `Electron binary not found at ${bin}. Run 'npm install' in src/apps/electron first.`,
    );
  }
  return bin;
}

function ensureElectronDistBuilt(skipBuild) {
  const mainJs = path.join(ELECTRON_DIR, 'dist', 'main.js');
  const preloadJs = path.join(ELECTRON_DIR, 'dist', 'preload.js');
  if (skipBuild && fs.existsSync(mainJs) && fs.existsSync(preloadJs)) {
    return;
  }
  let needsBuild = !fs.existsSync(mainJs) || !fs.existsSync(preloadJs);
  if (!needsBuild) {
    const oldestDist = Math.min(fs.statSync(mainJs).mtimeMs, fs.statSync(preloadJs).mtimeMs);
    const srcDir = path.join(ELECTRON_DIR, 'src');
    for (const name of fs.readdirSync(srcDir)) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
      if (fs.statSync(path.join(srcDir, name)).mtimeMs > oldestDist) {
        needsBuild = true;
        break;
      }
    }
  }
  if (!needsBuild) return;

  const npmCmd = IS_WIN ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['run', 'build'], {
    cwd: ELECTRON_DIR,
    stdio: 'pipe',
    encoding: 'utf8',
    shell: IS_WIN,
  });
  if (res.status !== 0) {
    throw new Error(
      `Failed to build Electron shell (rc=${res.status}):\n${res.stdout || ''}\n${res.stderr || ''}`,
    );
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

// Some tools and home resolvers bypass the Flint-specific directory settings.
// Redirect the OS-level profile variables as a second isolation layer.
function isolatedProfileEnv(root) {
  const values = {
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'roaming'),
    LOCALAPPDATA: path.join(root, 'local'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
  };
  for (const dir of new Set(Object.values(values))) fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const { root: drive } = path.parse(values.USERPROFILE);
    values.HOMEDRIVE = drive.slice(0, -1);
    values.HOMEPATH = path.sep + path.relative(drive, values.USERPROFILE);
  }
  return values;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (IS_WIN && child.pid) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // Ignore cleanup errors.
  }
}

// ---------------------------------------------------------------------------
// Minimal NDJSON JSON-RPC 2.0 Client for real `flint-daemon`
// ---------------------------------------------------------------------------

class SandboxDaemonClient {
  constructor(binaryPath, env, timeoutMs = 20_000) {
    this.binaryPath = binaryPath;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.pending = new Map();
    this.events = [];
    this.stderrLines = [];
    this.stdoutBuf = '';
  }

  async start() {
    this.child = spawn(this.binaryPath, ['--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        ...this.env,
        FLINT_HOST_SHELL: 'electron',
        FLINT_PARENT_PID: String(process.pid),
      },
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      this.stdoutBuf += chunk;
      let idx;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed.method === 'host/event' && parsed.params) {
          this.events.push(parsed.params);
        } else if (typeof parsed.id === 'string' && this.pending.has(parsed.id)) {
          const entry = this.pending.get(parsed.id);
          this.pending.delete(parsed.id);
          clearTimeout(entry.timer);
          if (parsed.error) {
            const err = new Error(parsed.error.message || 'Daemon RPC error');
            err.code = parsed.error.code;
            err.data = parsed.error.data;
            entry.reject(err);
          } else {
            entry.resolve(parsed.result);
          }
        }
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) {
          this.stderrLines.push(line.trim());
          if (this.stderrLines.length > 200) this.stderrLines.shift();
        }
      }
    });

    this.child.on('exit', (code, signal) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`flint-daemon exited during '${entry.method}' (code=${code}, signal=${signal})`),
        );
        this.pending.delete(id);
      }
    });

    const deadline = Date.now() + Math.min(this.timeoutMs, 15_000);
    while (Date.now() < deadline) {
      if (this.events.some(e => e.event === 'flint://daemon-ready')) {
        return;
      }
      if (this.child.exitCode !== null) {
        throw new Error(
          `flint-daemon exited before ready (code=${this.child.exitCode}):\n${this.stderrLines.join('\n')}`,
        );
      }
      await sleep(30);
    }
    throw new Error('Timed out waiting for flint://daemon-ready event');
  }

  invoke(method, params = {}) {
    if (!this.child || this.child.exitCode !== null) {
      return Promise.reject(new Error(`flint-daemon is not running while invoking '${method}'`));
    }
    const id = crypto.randomUUID();
    const frame = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`flint-daemon '${method}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(frame)}\n`, 'utf8');
    });
  }

  async stop() {
    if (!this.child) return;
    try {
      await Promise.race([this.invoke('daemon_shutdown', {}), sleep(500)]);
    } catch {
      // Ignore shutdown races.
    }
    try {
      this.child.stdin.end();
    } catch {
      // Ignore.
    }
    await sleep(100);
    killProcessTree(this.child);
    this.child = null;
  }
}

// ---------------------------------------------------------------------------
// Zero-dependency CDP WebSocket Client (Node 22 built-in global WebSocket)
// ---------------------------------------------------------------------------

class CdpClient {
  constructor(wsUrl, timeoutMs = 20_000) {
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    if (typeof WebSocket !== 'function') {
      throw new Error('Node 22+ global WebSocket is required for zero-dependency CDP automation');
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => reject(new Error(`CDP connect timed out: ${this.wsUrl}`)), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener('error', err => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err?.message || 'unknown'}`));
      });
      ws.addEventListener('message', ev => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          return;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        } else if (typeof msg.method === 'string') {
          const set = this.listeners.get(msg.method);
          if (set) {
            for (const fn of set) {
              try {
                fn(msg.params);
              } catch {
                // Ignore listener error.
              }
            }
          }
        }
      });
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open while calling ${method}`));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, awaitPromise = true) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Renderer evaluation exception';
      throw new Error(desc);
    }
    return res.result?.value;
  }

  async waitFor(expression, description, timeoutMs = this.timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    do {
      const value = await this.evaluate(expression);
      if (value) return value;
      await sleep(125);
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
  }

  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // Ignore.
    }
  }
}

// ---------------------------------------------------------------------------
// Check Runner Helper
// ---------------------------------------------------------------------------

function createReport(meta) {
  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    ...meta,
    summary: { passed: 0, failed: 0, skipped: 0, total: 0 },
    checks: [],
    screenshots: [],
    rendererConsoleErrors: [],
    uncaughtExceptions: [],
    daemonStderrTail: [],
  };
}

async function runCheck(report, id, layer, suggestedFiles, fn) {
  const started = Date.now();
  process.stdout.write(`  [RUN ] ${layer}:${id} ... `);
  try {
    const evidence = await fn();
    const durationMs = Date.now() - started;
    report.checks.push({
      id,
      layer,
      status: 'pass',
      durationMs,
      evidence: evidence ?? null,
      error: null,
      suggestedFiles,
    });
    report.summary.passed += 1;
    report.summary.total += 1;
    console.log(`PASS (${durationMs}ms)`);
  } catch (err) {
    const durationMs = Date.now() - started;
    const message = err instanceof Error ? err.message : String(err);
    report.checks.push({
      id,
      layer,
      status: 'fail',
      durationMs,
      evidence: null,
      error: message,
      suggestedFiles,
    });
    report.summary.failed += 1;
    report.summary.total += 1;
    console.log(`FAIL (${durationMs}ms)\n         -> ${message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ---------------------------------------------------------------------------
// Layer 1: Real `flint-daemon` Protocol & Data-Safety Suite
// ---------------------------------------------------------------------------

async function runDaemonLayer(report, daemonBin, sandboxRoot, timeoutMs) {
  console.log('\n=== Layer 1: Real flint-daemon Sandbox Verification ===');

  const dataDir = path.join(sandboxRoot, 'flint-data');
  const homeDir = path.join(sandboxRoot, 'flint-home');
  const configPath = path.join(dataDir, 'config', 'app.json');
  const projectDir = path.join(sandboxRoot, 'ws-main-project');
  const worktreeDir = path.join(sandboxRoot, 'ws-worktree-valid');
  const offlineDir = path.join(sandboxRoot, 'ws-offline-drive');

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.mkdirSync(offlineDir, { recursive: true });

  // 1. P0 #2: Corrupt app.json protection (dedicated isolated daemon instance)
  await runCheck(
    report,
    'config_corrupt_no_overwrite',
    'daemon',
    ['src/crates/flint/daemon-rpc/src/config.rs'],
    async () => {
      const corruptDir = path.join(sandboxRoot, 'corrupt-config-case');
      const corruptCfg = path.join(corruptDir, 'config', 'app.json');
      fs.mkdirSync(path.dirname(corruptCfg), { recursive: true });
      const originalRaw = '{ invalid json that must stay untouched';
      fs.writeFileSync(corruptCfg, originalRaw, 'utf8');

      const client = new SandboxDaemonClient(
        daemonBin,
        {
          ...isolatedProfileEnv(path.join(corruptDir, 'profile')),
          FLINT_DATA_DIR: corruptDir,
          FLINT_CONFIG_PATH: corruptCfg,
          FLINT_HOME_DIR: path.join(corruptDir, 'home'),
        },
        timeoutMs,
      );
      await client.start();
      try {
        let rejected = false;
        try {
          await client.invoke('set_config', {
            request: { path: 'app.language', value: 'en-US' },
          });
        } catch (err) {
          rejected = /unreadable|Refusing to overwrite/i.test(err.message);
        }
        assert(rejected, 'set_config should refuse overwriting unreadable app.json');
        assert(
          fs.readFileSync(corruptCfg, 'utf8') === originalRaw,
          'corrupt app.json bytes were altered!',
        );

        // Repair on disk and verify seamless write recovery without daemon restart
        fs.writeFileSync(corruptCfg, JSON.stringify({ ai: { defaultModel: 'gemini-4-neon' } }), 'utf8');
        await client.invoke('set_config', {
          request: { path: 'app.language', value: 'zh-CN' },
        });
        const saved = JSON.parse(fs.readFileSync(corruptCfg, 'utf8'));
        assert(saved.ai?.defaultModel === 'gemini-4-neon', 'existing config keys lost after recovery');
        assert(saved.app?.language === 'zh-CN', 'new setting not saved after recovery');
        return { preservedCorruptBytes: true, recoveredAfterRepair: true };
      } finally {
        await client.stop();
      }
    },
  );

  // Seed clean config for main daemon sandbox
  fs.writeFileSync(
    configPath,
    JSON.stringify({ app: { language: 'zh-CN' }, ai: { models: [] } }, null, 2),
    'utf8',
  );

  const sharedEnv = {
    ...isolatedProfileEnv(path.join(sandboxRoot, 'profile')),
    FLINT_DATA_DIR: dataDir,
    FLINT_CONFIG_PATH: configPath,
    FLINT_HOME_DIR: homeDir,
    OPENBITFUN_USER_ROOT: dataDir,
    OPENBITFUN_HOME: homeDir,
    OPENBITFUN_E2E_STORAGE_GUARD: '1',
  };
  const daemon = new SandboxDaemonClient(daemonBin, sharedEnv, timeoutMs);
  await daemon.start();

  let mainWsId = '';
  let offlineWsId = '';
  const acpHistorySessionId = 'sandbox-acp-history-01';
  const acpReplySentinel = 'SANDBOX_ACP_LAST_TURN_VISIBLE_OK';

  try {
    // 2. Handshake & version
    await runCheck(
      report,
      'daemon_handshake_and_ping',
      'daemon',
      ['src/crates/flint/daemon-rpc/src/lib.rs'],
      async () => {
        const pong = await daemon.invoke('daemon_ping', {});
        const ver = await daemon.invoke('get_app_version', {});
        assert(pong?.pong === true && pong.protocolVersion === 1, 'Invalid daemon handshake');
        assert(typeof ver === 'string' && ver.trim().length > 0, 'Empty app version');
        return { version: ver };
      },
    );

    // 3. P0 #3: Offline Windows drive preserves workspace registration
    await runCheck(
      report,
      'workspace_offline_drive_preserved',
      'daemon',
      ['src/crates/flint/daemon-rpc/src/workspace.rs'],
      async () => {
        const mainWs = await daemon.invoke('open_workspace', {
          request: { path: projectDir },
        });
        const offWs = await daemon.invoke('open_workspace', {
          request: { path: offlineDir },
        });
        mainWsId = mainWs.id;
        offlineWsId = offWs.id;
        assert(mainWsId && offlineWsId, 'open_workspace did not return workspace IDs');

        // Simulate drive disconnect
        fs.rmSync(offlineDir, { recursive: true, force: true });
        const startup = await daemon.invoke('initialize_workspace_startup_state', {});
        assert(
          startup.cleanupRemovedCount === 0,
          `Expected cleanupRemovedCount=0, got ${startup.cleanupRemovedCount}`,
        );
        const openedAfter = await daemon.invoke('get_opened_workspaces', {});
        const preserved = openedAfter.find(w => w.id === offlineWsId);
        assert(preserved, 'Offline workspace ID was deleted from catalog!');
        assert(preserved.isAvailable === false, 'Offline workspace should have isAvailable=false');

        // Simulate drive reconnect
        fs.mkdirSync(offlineDir, { recursive: true });
        const openedRecovered = await daemon.invoke('get_opened_workspaces', {});
        const recovered = openedRecovered.find(w => w.id === offlineWsId);
        assert(recovered && recovered.isAvailable === true, 'Reconnected workspace did not recover');
        return { mainWsId, offlineWsId, preservedWhileOffline: true, recoveredOnReconnect: true };
      },
    );

    // 4. Sidebar ordering + touch_session_activity revision stability + Idle ACP restore
    await runCheck(
      report,
      'sessions_ordering_and_idle_acp_restore',
      'daemon',
      [
        'src/crates/flint/daemon-rpc/src/sessions.rs',
        'src/crates/flint/daemon-rpc/src/chat_ai.rs',
      ],
      async () => {
        const now = Date.now();
        const seedMeta = (sid, name, createdAt, lastActiveAt, lastFinishedAt) =>
          daemon.invoke('save_session_metadata', {
            request: {
              workspaceId: mainWsId,
              metadata: {
                sessionId: sid,
                sessionName: name,
                agentType: 'acp:antigravity',
                modelName: 'gemini-4-neon',
                createdAt,
                lastActiveAt,
                lastFinishedAt,
                turnCount: 1,
                messageCount: 2,
                toolCallCount: 0,
                status: 'active',
                workspaceId: mainWsId,
                workspacePath: projectDir,
                customMetadata: {
                  sessionProvider: 'acp',
                  acpClientId: 'antigravity',
                  acpRemoteSessionId: 'remote-thread-original',
                  acpResumeStrategy: 'load',
                  acpSessionOptions: {
                    currentModelId: 'gemini-4-neon',
                    configOptions: [
                      {
                        id: 'thought_level', name: 'Thought level', category: 'thought_level',
                        type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }],
                      },
                    ],
                  },
                },
              },
            },
          });

        await seedMeta('sandbox-old-touched', 'Old Touched Thread', now - 90_000, now - 1_000, now - 80_000);
        await seedMeta(acpHistorySessionId, 'Sandbox ACP Visible Reply', now - 60_000, now - 10_000, now - 5_000);
        await seedMeta('sandbox-mid-recent', 'Middle Recent Thread', now - 50_000, now - 20_000, now - 20_000);

        await daemon.invoke('save_session_turn', {
          request: {
            workspaceId: mainWsId,
            turnData: {
              turnId: 'turn-acp-0',
              turnIndex: 0,
              sessionId: acpHistorySessionId,
              timestamp: now - 5_000,
              endTime: now - 4_000,
              kind: 'user_dialog',
              agentType: 'acp:antigravity',
              userMessage: {
                id: 'u-acp-0',
                content: 'Verify history rendering',
                timestamp: now - 5_000,
              },
              modelRounds: [
                {
                  id: 'round-acp-0',
                  index: 0,
                  textItems: [
                    {
                      id: 'txt-acp-0',
                      content: acpReplySentinel,
                      isStreaming: false,
                      timestamp: now - 4_000,
                    },
                  ],
                  toolItems: [],
                  thinkingItems: [],
                  startTime: now - 4_500,
                  endTime: now - 4_000,
                  status: 'completed',
                },
              ],
              status: 'completed',
            },
          },
        });

        const query = { workspaceId: mainWsId, ordering: 'updated', source: 'openbitfun' };
        const page1 = await daemon.invoke('list_persisted_sessions_page', {
          request: { workspaceId: mainWsId, limit: 2, query },
        });
        const ids1 = page1.sessions.map(s => s.sessionId);
        assert(
          ids1[0] === acpHistorySessionId && ids1[1] === 'sandbox-mid-recent',
          `Expected [${acpHistorySessionId}, sandbox-mid-recent], got ${JSON.stringify(ids1)}`,
        );

        await daemon.invoke('touch_session_activity', {
          request: { workspaceId: mainWsId, sessionId: 'sandbox-old-touched' },
        });
        const page2 = await daemon.invoke('list_persisted_sessions_page', {
          request: { workspaceId: mainWsId, limit: 2, cursor: page1.nextCursor, query },
        });
        assert(
          page2.catalogRevision === page1.catalogRevision && !page2.catalogReset,
          'touch_session_activity unexpectedly invalidated catalogRevision',
        );

        const view = await daemon.invoke('restore_session_view', {
          request: { workspaceId: mainWsId, sessionId: acpHistorySessionId },
        });
        assert(
          view.runtimeEventSnapshot === null,
          `Idle ACP restore must have runtimeEventSnapshot=null, got ${JSON.stringify(view.runtimeEventSnapshot)}`,
        );
        const text = view.turns?.[0]?.modelRounds?.[0]?.textItems?.[0]?.content;
        assert(text === acpReplySentinel, `Expected restored ACP reply sentinel, got ${text}`);
        const savedOptions = await daemon.invoke('get_acp_session_options', {
          request: { clientId: 'antigravity', workspaceId: mainWsId, sessionId: acpHistorySessionId, observeOnly: true },
        });
        assert(savedOptions.agentDisconnected === true, 'Reading saved ACP options started the agent');
        assert(savedOptions.currentModelId === 'gemini-4-neon' &&
          savedOptions.configOptions?.some(option => option.id === 'thought_level' && option.currentValue === 'high'),
        'Idle ACP history did not preserve its saved model and config options');
        return { page1Order: ids1, idleSnapshotIsNull: true, lastTurnPreserved: true, savedOptionsAvailableOffline: true };
      },
    );

    // 5. Draft sessionId preservation + ACP Fork isolation
    await runCheck(
      report,
      'draft_session_id_and_acp_fork_isolation',
      'daemon',
      [
        'src/crates/flint/daemon-rpc/src/sessions.rs',
        'src/crates/flint/daemon-rpc/src/acp_bridge.rs',
      ],
      async () => {
        const draftId = `draft-sandbox-${Date.now()}`;
        const created = await daemon.invoke('create_session', {
          request: {
            sessionId: draftId,
            sessionName: 'Draft Preserved',
            agentType: 'Standard',
            workspaceId: mainWsId,
            workspacePath: projectDir,
          },
        });
        assert(
          created.sessionId === draftId,
          `Draft sessionId not preserved: expected ${draftId}, got ${created.sessionId}`,
        );

        const forked = await daemon.invoke('fork_session', {
          request: {
            workspaceId: mainWsId,
            sourceSessionId: acpHistorySessionId,
            sourceTurnId: 'turn-acp-0',
          },
        });
        const forkedMeta = await daemon.invoke('load_persisted_session_metadata', {
          request: { workspaceId: mainWsId, sessionId: forked.sessionId },
        });
        const cm = forkedMeta.customMetadata || {};
        assert(!cm.acpRemoteSessionId, 'Forked ACP session leaked source acpRemoteSessionId');
        assert(cm.acpDefaultModelId === 'gemini-4-neon', 'Forked ACP session lost model override');
        assert(cm.acpDefaultReasoningPreset === 'high', 'Forked ACP session lost reasoning preset');
        assert(
          cm.acpSeedHistoryContextPending === true,
          'Forked ACP session missing acpSeedHistoryContextPending=true',
        );
        return { draftIdPreserved: true, forkedSessionId: forked.sessionId };
      },
    );

    // 6. P1 #6 SSH refusal + P1 #5 Worktree validation + P2 #15 Manual title protection
    await runCheck(
      report,
      'ssh_refusal_worktree_validation_and_manual_title_guard',
      'daemon',
      [
        'src/crates/flint/daemon-rpc/src/kernel.rs',
        'src/crates/flint/daemon-rpc/src/sessions.rs',
        'src/crates/flint/daemon-rpc/src/chat_ai.rs',
      ],
      async () => {
        // SSH refusal
        let sshBlocked = false;
        try {
          await daemon.invoke('flint_kernel_open_session', {
            request: {
              sessionId: 'sandbox-ssh-blocked',
              workspacePath: '/home/dev/remote-project',
              remoteConnectionId: 'ssh-dev@devbox-01',
            },
          });
        } catch (err) {
          sshBlocked = /Remote SSH workspace execution is not supported/i.test(err.message);
        }
        assert(sshBlocked, 'SSH remote kernel session was NOT rejected!');

        // Invalid worktree executionTarget must fail
        let badWorktreeRejected = false;
        try {
          await daemon.invoke('create_session', {
            request: {
              sessionName: 'Bad Worktree',
              agentType: 'Standard',
              workspaceId: mainWsId,
              workspacePath: projectDir,
              executionTarget: {
                kind: 'worktree',
                rootPath: path.join(sandboxRoot, 'does-not-exist-wt'),
              },
            },
          });
        } catch (err) {
          badWorktreeRejected = /does not exist/i.test(err.message);
        }
        assert(badWorktreeRejected, 'Non-existent worktree executionTarget was accepted!');

        // Valid worktree succeeds
        const goodWt = await daemon.invoke('create_session', {
          request: {
            sessionName: 'Valid Worktree Session',
            agentType: 'Standard',
            workspaceId: mainWsId,
            workspacePath: projectDir,
            executionTarget: {
              kind: 'worktree',
              rootPath: worktreeDir,
            },
          },
        });
        assert(goodWt.sessionId, 'Valid worktree session creation failed');

        // Manual title must not be overwritten by generate_session_title
        await daemon.invoke('update_session_title', {
          request: {
            workspaceId: mainWsId,
            sessionId: goodWt.sessionId,
            title: 'My Manual Title',
          },
        });
        const generated = await daemon.invoke('generate_session_title', {
          request: {
            workspaceId: mainWsId,
            sessionId: goodWt.sessionId,
            userMessage: 'Some long auto title candidate that must not overwrite manual title',
          },
        });
        assert(
          generated === 'My Manual Title',
          `Auto title overwrote manual title: got '${generated}'`,
        );
        return { sshBlocked, badWorktreeRejected, manualTitleProtected: true };
      },
    );

    // 7. Honest contracts: rewind disabled, cancel_tool rejects unknown running tool
    await runCheck(
      report,
      'honest_rewind_and_cancel_tool_contracts',
      'daemon',
      ['src/crates/flint/daemon-rpc/src/chat_ai.rs'],
      async () => {
        const chk = await daemon.invoke('get_turn_checkpoints', {
          request: { sessionId: acpHistorySessionId },
        });
        assert(
          chk.capabilities?.conversationOnlyRewind === true,
          `conversationOnlyRewind should be true now that real checkpoint_bridge rewind is wired, got ${JSON.stringify(chk.capabilities)}`,
        );

        let cancelToolRejected = false;
        try {
          await daemon.invoke('cancel_tool', {
            request: { toolUseId: 'running-tool-does-not-exist' },
          });
        } catch (err) {
          cancelToolRejected = /Cannot cancel running tool/i.test(err.message);
        }
        assert(cancelToolRejected, 'cancel_tool returned fake success for non-cancellable tool');

        // Real dialog queue routing: submitting against unconfigured model must surface real execution instead of silent queued no-op
        const queueRes = await daemon.invoke('manage_dialog_queue', {
          request: {
            sessionId: 'sandbox-native-queue-check',
            action: 'submit',
            workspaceId: mainWsId,
            workspacePath: projectDir,
            message: {
              turnId: 'turn-queue-01',
              content: 'Hello from sandbox queue',
              agentType: 'Standard',
            },
          },
        });
        assert(
          queueRes.receipt?.status === 'started',
          `Expected host dialog queue to actually start turn on idle session, got status=${queueRes.receipt?.status}`,
        );
        return {
          conversationOnlyRewind: false,
          cancelToolHonestError: true,
          hostQueueDispatchedStatus: queueRes.receipt.status,
        };
      },
    );
  } finally {
    report.daemonStderrTail = daemon.stderrLines.slice(-40);
    await daemon.stop();
  }

  return { dataDir, homeDir, configPath, mainWsId, acpHistorySessionId, acpReplySentinel };
}

// ---------------------------------------------------------------------------
// Layer 2: Real Electron Window CDP Verification + Screenshots
// ---------------------------------------------------------------------------

async function runElectronLayer(report, daemonBin, sandboxRoot, seeded, opts) {
  console.log('\n=== Layer 2: Real Electron Window CDP Verification ===');

  if (!fs.existsSync(WEB_UI_DIST)) {
    throw new Error(
      `Built web-ui bundle not found at ${WEB_UI_DIST}. Build src/web-ui first or run '--suite daemon'.`,
    );
  }
  ensureElectronDistBuilt(opts.skipElectronBuild);
  const electronBin = resolveElectronBinary();
  const cdpPort = await findFreePort();
  const userDataDir = path.join(sandboxRoot, 'electron-user-data');
  fs.mkdirSync(userDataDir, { recursive: true });

  const env = {
    ...process.env,
    ...isolatedProfileEnv(path.join(sandboxRoot, 'profile')),
    FLINT_DAEMON_BIN: daemonBin,
    FLINT_DATA_DIR: seeded.dataDir,
    FLINT_CONFIG_PATH: seeded.configPath,
    FLINT_HOME_DIR: seeded.homeDir,
    OPENBITFUN_USER_ROOT: seeded.dataDir,
    OPENBITFUN_HOME: seeded.homeDir,
    OPENBITFUN_E2E_STORAGE_GUARD: '1',
    FLINT_ELECTRON_USER_DATA_DIR: userDataDir,
    FLINT_ELECTRON_QA_HEADLESS: opts.headless ? '1' : '0',
  };
  delete env.FLINT_ELECTRON_SMOKE;
  delete env.FLINT_RENDERER_URL;

  const args = [
    ELECTRON_DIR,
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
  ];

  const electronStderr = [];
  let partialStderr = '';
  const child = spawn(electronBin, args, {
    cwd: ELECTRON_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: opts.headless,
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    const lines = (partialStderr + chunk).split(/\r?\n/);
    partialStderr = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('[renderer:error] ')) {
        report.rendererConsoleErrors.push(line.slice(0, 500));
      }
      if (line.trim()) {
        electronStderr.push(line.trim());
        if (electronStderr.length > 120) electronStderr.shift();
      }
    }
  });

  let cdp = null;
  const screenshotDir = path.join(opts.outDir, 'screenshots');

  try {
    // Wait for CDP endpoint and main app page target
    let pageTarget = null;
    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `Electron exited prematurely (code=${child.exitCode}):\n${electronStderr.join('\n')}`,
        );
      }
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        if (res.ok) {
          const targets = await res.json();
          pageTarget = targets.find(
            t =>
              t.type === 'page' &&
              typeof t.webSocketDebuggerUrl === 'string' &&
              (t.url?.startsWith('flint://') || t.url?.includes('index.html')),
          );
          if (pageTarget) break;
        }
      } catch {
        // Not listening yet.
      }
      await sleep(250);
    }
    assert(pageTarget, `Timed out waiting for Electron CDP page target on port ${cdpPort}`);

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl, opts.timeoutMs);
    await cdp.connect();
    cdp.on('Runtime.consoleAPICalled', params => {
      if (params.type === 'error') {
        const text = (params.args || [])
          .map(a => a.value ?? a.description ?? a.type)
          .join(' ');
        report.rendererConsoleErrors.push(text.slice(0, 500));
      }
    });
    cdp.on('Runtime.exceptionThrown', params => {
      const desc =
        params.exceptionDetails?.exception?.description ||
        params.exceptionDetails?.text ||
        'Uncaught renderer exception';
      report.uncaughtExceptions.push(String(desc).slice(0, 500));
    });

    cdp.on('Log.entryAdded', ({ entry }) => {
      if (entry.level === 'error') {
        report.rendererConsoleErrors.push(`${entry.source}: ${entry.text}`.slice(0, 500));
      }
    });
    // Subscribe before enabling the domains, which replay buffered startup messages.
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');

    // 1. Verify full renderer hydration + preload bridge + live daemon IPC
    await runCheck(
      report,
      'electron_hydration_and_preload_ipc',
      'electron',
      [
        'src/apps/electron/src/main.ts',
        'src/apps/electron/src/preload.ts',
        'src/apps/electron/src/windows.ts',
      ],
      async () => {
        const waitDeadline = Date.now() + Math.min(opts.timeoutMs, 25_000);
        let readyState = null;
        while (Date.now() < waitDeadline) {
          readyState = await cdp.evaluate(`(() => {
            const root = document.getElementById('root');
            const text = (document.body?.innerText || '').trim();
            return {
              title: document.title,
              url: location.href,
              hasBridge: Boolean(window.__FLINT_DESKTOP_HOST__?.transport?.invoke),
              rootChildren: root ? root.children.length : 0,
              textLen: text.length,
              isSmokePlaceholder: text === 'Flint Electron Shell',
              isStartupError: document.title === 'Flint Startup Error',
            };
          })()`);
          if (
            readyState &&
            readyState.hasBridge &&
            readyState.rootChildren > 0 &&
            readyState.textLen > 20 &&
            !readyState.isSmokePlaceholder &&
            !readyState.isStartupError
          ) {
            break;
          }
          await sleep(300);
        }
        assert(readyState?.hasBridge, 'window.__FLINT_DESKTOP_HOST__ bridge missing');
        assert(!readyState.isSmokePlaceholder, 'Window rendered Smoke Probe placeholder!');
        assert(!readyState.isStartupError, 'Window rendered HTTP 503 Startup Error page!');
        assert(readyState.rootChildren > 0 && readyState.textLen > 20, 'React root appears blank');

        const ping = await cdp.evaluate(
          `window.__FLINT_DESKTOP_HOST__.transport.invoke('daemon_ping', {})`,
        );
        const opened = await cdp.evaluate(
          `window.__FLINT_DESKTOP_HOST__.transport.invoke('get_opened_workspaces', {})`,
        );
        const appDataDir = await cdp.evaluate('window.__FLINT_DESKTOP_HOST__.path.appDataDir()');
        assert(path.resolve(appDataDir) === seeded.dataDir, 'Preload appDataDir escaped the sandbox');
        assert(ping?.pong === true, 'IPC daemon_ping did not return pong');
        assert(Array.isArray(opened) && opened.length >= 1, 'IPC get_opened_workspaces empty');

        const shot = await cdp.screenshot(path.join(screenshotDir, '01-startup-home.png'));
        report.screenshots.push({ id: '01-startup-home', path: shot });
        return { url: readyState.url, openedWorkspaceCount: opened.length, screenshot: shot };
      },
    );

    // 2. Verify real IPC session catalog + ACP history view restore + UI click/render check
    await runCheck(
      report,
      'electron_ipc_acp_history_and_ui_inspection',
      'electron',
      [
        'src/web-ui/src/infrastructure/api/adapters/electron-adapter.ts',
        'src/crates/flint/daemon-rpc/src/sessions.rs',
        'src/crates/flint/daemon-rpc/src/chat_ai.rs',
      ],
      async () => {
        const view = await cdp.evaluate(`(async () => {
          const invoke = window.__FLINT_DESKTOP_HOST__.transport.invoke;
          const page = await invoke('list_persisted_sessions_page', {
            request: {
              workspaceId: ${JSON.stringify(seeded.mainWsId)},
              limit: 10,
              query: {
                workspaceId: ${JSON.stringify(seeded.mainWsId)},
                ordering: 'updated',
                source: 'openbitfun'
              }
            }
          });
          const restored = await invoke('restore_session_view', {
            request: {
              workspaceId: ${JSON.stringify(seeded.mainWsId)},
              sessionId: ${JSON.stringify(seeded.acpHistorySessionId)}
            }
          });
          return {
            sessionIds: (page?.sessions || []).map(s => s.sessionId),
            runtimeEventSnapshot: restored?.runtimeEventSnapshot ?? null,
            lastReply: restored?.turns?.[0]?.modelRounds?.[0]?.textItems?.[0]?.content ?? null,
          };
        })()`);

        assert(
          view.sessionIds.includes(seeded.acpHistorySessionId),
          `Seeded ACP session missing from Electron IPC catalog: ${JSON.stringify(view.sessionIds)}`,
        );
        assert(
          view.runtimeEventSnapshot === null,
          'Electron IPC restore_session_view returned non-null snapshot for idle ACP session',
        );
        assert(
          view.lastReply === seeded.acpReplySentinel,
          `Electron IPC lastReply mismatch: ${view.lastReply}`,
        );

        const rowSelector = ['nav-session-item', 'nav-device-session-item']
          .map(id => `[data-testid="${id}"][data-session-id="${seeded.acpHistorySessionId}"]`)
          .join(',');
        const row = `document.querySelector(${JSON.stringify(rowSelector)})`;
        const toggle = '[data-testid="nav-workspace-sessions-toggle"][data-workspace-id="' + seeded.mainWsId + '"][aria-expanded="false"]';
        await cdp.evaluate(`document.querySelector(${JSON.stringify(toggle)})?.click()`);
        try {
          const expanded = await cdp.waitFor(`(() => {
            if (${row}?.getClientRects().length) return 'visible';
            const workspace = document.querySelector('[data-testid="nav-workspace-item"][data-workspace-id="${seeded.mainWsId}"]');
            const more = workspace?.querySelector('[data-session-nav-toggle-action="show-more"]');
            if (!more?.getClientRects().length) return false;
            more.click();
            return 'expanded';
          })()`, 'seeded ACP row or Show More');
          if (expanded !== 'visible') {
            await cdp.waitFor(`Boolean(${row}?.getClientRects().length)`, 'seeded ACP sidebar row');
          }
        } catch (error) {
          const diagnostics = await cdp.evaluate(`({
            rows: [...document.querySelectorAll('[data-session-id]')].map(e => e.dataset.sessionId),
            workspaces: [...document.querySelectorAll('[data-testid="nav-workspace-item"]')].map(e => e.dataset.workspaceId),
            body: document.body.innerText.slice(0, 900),
          })`);
          const shot = await cdp.screenshot(path.join(screenshotDir, '02-session-missing.png'));
          report.screenshots.push({ id: '02-session-missing', path: shot });
          throw new Error(`${error.message}: ${JSON.stringify(diagnostics)}`);
        }
        await cdp.evaluate(`${row}.click()`);
        const visibleReply = await cdp.waitFor(`(() => {
          const text = ${JSON.stringify(seeded.acpReplySentinel)};
          const walker = document.createTreeWalker(document.getElementById('root'), NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            const index = node.textContent.indexOf(text);
            if (index < 0) continue;
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + text.length);
            const rect = range.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) continue;
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            if (hit && node.parentElement.contains(hit)) return true;
          }
          return false;
        })()`, 'last ACP reply visible in the viewport');
        // The clean profile has no Antigravity account: archived text stays readable
        // while the composer explicitly requests sign-in and cannot send.
        const signedOut = await cdp.waitFor(`(() => {
          const model = [...document.querySelectorAll('[data-openbitfun-component="model-selector"][data-openbitfun-part="root"]')]
            .find(el => el.dataset.openbitfunState?.split(' ').includes('sign-in-required') && el.getClientRects().length);
          const sends = [...document.querySelectorAll('[data-testid="chat-input-send-btn"]')]
            .filter(el => el.getClientRects().length);
          return Boolean(model && sends.length > 0 && sends.every(button => button.disabled));
        })()`, 'readable ACP history with signed-out composer and disabled send');
        const shot = await cdp.screenshot(path.join(screenshotDir, '02-session-view.png'));
        report.screenshots.push({ id: '02-session-view', path: shot });
        return { clickedSidebarSession: true, visibleReply, signedOutSendDisabled: signedOut, screenshot: shot };
      },
    );

    // Exercise route changes through the actual navigation controls, not the scene store.
    await runCheck(
      report,
      'electron_settings_and_skills_navigation',
      'electron',
      ['src/web-ui/src/app/components/NavPanel', 'src/web-ui/src/app/scenes/settings', 'src/web-ui/src/app/scenes/skills'],
      async () => {
        const visibleElement = selector => `(() => {
          const element = document.querySelector(${JSON.stringify(selector)});
          return Boolean(element?.checkVisibility({visibilityProperty: true}));
        })()`;
        const click = async selector => {
          await cdp.waitFor(visibleElement(selector), selector);
          await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
        };
        const take = async id => {
          const shot = await cdp.screenshot(path.join(screenshotDir, `${id}.png`));
          report.screenshots.push({ id, path: shot });
          return shot;
        };
        await click('[data-testid="nav-footer-settings-item"]');
        await click('[data-testid="nav-settings-open-item"]');
        const settings = '[data-testid="settings-scene"][data-settings-active="true"] [data-testid="settings-scene-content"] [data-openbitfun-part="pageHeaderTitle"]';
        await cdp.waitFor(visibleElement(settings), 'loaded Settings page');
        await click('[data-settings-page="application.general"]');
        const generalDefaults = await cdp.waitFor(`(() => {
          const scene = document.querySelector('[data-testid="settings-scene"][data-settings-active="true"]');
          const read = key => scene?.querySelector(
            '[data-openbitfun-component="application-settings"][data-openbitfun-part="' + key + '"] input[role="switch"]'
          );
          const launch = read('launchAtLogin');
          const sleep = read('preventSleep');
          if (!launch || !sleep || launch.disabled || sleep.disabled) return false;
          return { launchAtLogin: launch.checked, preventSleep: sleep.checked };
        })()`, 'initialized general settings switches');
        assert(generalDefaults.launchAtLogin === false, 'Sandbox launch-at-login default is not off');
        assert(generalDefaults.preventSleep === false, 'Sandbox prevent-sleep default is not off');
        const settingsScreenshot = await take('03-settings');

        await click('[data-testid="nav-builtin.skills.installed"]');
        const skills = '[data-testid="agent-skill-panel"]';
        await cdp.waitFor(visibleElement(skills), 'installed Skills page');
        await cdp.waitFor(`(() => {
          const panel = document.querySelector(${JSON.stringify(skills)});
          return Boolean(panel && !panel.querySelector('[aria-busy="true"]') &&
            panel.querySelector('[data-testid="skill-list"], [data-testid="skill-list-empty"]'));
        })()`, 'installed Skills result');
        assert(!(await cdp.evaluate(visibleElement('[data-testid="app-error-boundary"]'))), 'App error boundary became visible');
        return { generalDefaults, settingsScreenshot, skillsScreenshot: await take('04-skills') };
      },
    );

    // 3. Verify zero uncaught renderer exceptions across the entire run
    await runCheck(
      report,
      'electron_zero_renderer_errors',
      'electron',
      ['src/web-ui/src/app/App.tsx', 'src/apps/electron/src/preload.ts'],
      async () => {
        assert(
          report.uncaughtExceptions.length === 0,
          `Uncaught renderer exceptions detected:\n${report.uncaughtExceptions.join('\n')}`,
        );
        assert(
          report.rendererConsoleErrors.length === 0,
          `Renderer console errors detected:\n${report.rendererConsoleErrors.join('\n')}`,
        );
        return {
          uncaughtExceptions: 0,
          consoleErrorCount: report.rendererConsoleErrors.length,
        };
      },
    );
  } finally {
    cdp?.close();
    killProcessTree(child);
    if (electronStderr.length > 0) {
      report.daemonStderrTail.push(...electronStderr.slice(-30));
    }
  }
}

// ---------------------------------------------------------------------------
// Report Writers (JSON + AI-friendly Markdown)
// ---------------------------------------------------------------------------

function writeReports(report, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'report.json');
  const mdPath = path.join(outDir, 'REPORT.md');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');

  const lines = [
    '# Flint Electron Sandbox Verification Report',
    '',
    `- **Status**: ${report.summary.failed === 0 ? 'ALL GREEN' : 'FAILED'} (${report.summary.passed}/${report.summary.total} passed)`,
    `- **Timestamp**: ${report.timestamp}`,
    `- **Suite**: \`${report.suite}\``,
    `- **Daemon Binary**: \`${report.daemonBin}\``,
    `- **Daemon SHA-256**: \`${report.daemonSha256}\``,
    `- **Sandbox Root**: \`${report.sandboxRoot}\``,
    '',
    '## Check Results',
    '',
    '| Layer | Check | Status | Duration | Details |',
    '|---|---|---|---|---|',
  ];

  for (const c of report.checks) {
    const detail = c.status === 'pass' ? 'OK' : String(c.error || 'failed').replace(/\r?\n/g, ' ');
    lines.push(`| ${c.layer} | \`${c.id}\` | **${c.status.toUpperCase()}** | ${c.durationMs}ms | ${detail} |`);
  }

  const failed = report.checks.filter(c => c.status === 'fail');
  if (failed.length > 0) {
    lines.push('', '## Failed Checks (Fix Targets)', '');
    for (const f of failed) {
      lines.push(`### \`${f.layer}:${f.id}\``);
      lines.push(`- **Error**: ${f.error}`);
      if (f.suggestedFiles?.length) {
        lines.push(`- **Suggested Files**: ${f.suggestedFiles.map(s => `\`${s}\``).join(', ')}`);
      }
      lines.push('');
    }
  }

  if (report.screenshots.length > 0) {
    lines.push('', '## Screenshots (Inspect Visually)', '');
    for (const s of report.screenshots) {
      lines.push(`- \`${s.id}\`: \`${s.path}\``);
    }
  }

  if (report.rendererConsoleErrors.length > 0) {
    lines.push('', '## Renderer Console Errors', '');
    for (const err of report.rendererConsoleErrors.slice(0, 30)) {
      lines.push(`- ${err}`);
    }
  }

  if (report.daemonStderrTail.length > 0) {
    lines.push('', '## Daemon / Electron Stderr Tail', '', '```text');
    lines.push(...report.daemonStderrTail.slice(-40));
    lines.push('```');
  }

  fs.writeFileSync(mdPath, `${lines.join('\n')}\n`, 'utf8');
  return { jsonPath, mdPath };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const daemonBin = resolveDaemonBinary(opts.daemonBin);
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-electron-qa-'));
  const outDir = opts.outDir ? path.resolve(opts.outDir) : path.join(sandboxRoot, 'report');
  opts.outDir = outDir;

  const report = createReport({
    suite: opts.suite,
    daemonBin,
    daemonSha256: crypto.createHash('sha256').update(fs.readFileSync(daemonBin)).digest('hex'),
    sandboxRoot,
    outDir,
  });

  console.log(`[flint-qa] Suite=${opts.suite}`);
  console.log(`[flint-qa] Daemon=${daemonBin}`);
  console.log(`[flint-qa] Sandbox=${sandboxRoot}`);
  console.log(`[flint-qa] ReportDir=${outDir}`);

  try {
    let seeded = null;
    if (opts.suite === 'all' || opts.suite === 'daemon') {
      seeded = await runDaemonLayer(report, daemonBin, sandboxRoot, opts.timeoutMs);
    }
    if (opts.suite === 'all' || opts.suite === 'electron') {
      if (!seeded) {
        seeded = await runDaemonLayer(report, daemonBin, sandboxRoot, opts.timeoutMs);
      }
      await runElectronLayer(report, daemonBin, sandboxRoot, seeded, opts);
    }
  } catch (fatal) {
    report.checks.push({
      id: 'runner_fatal',
      layer: 'runner',
      status: 'fail',
      durationMs: 0,
      evidence: null,
      error: fatal instanceof Error ? fatal.stack || fatal.message : String(fatal),
      suggestedFiles: ['scripts/qa/electron-sandbox-verify.mjs'],
    });
    report.summary.failed += 1;
    report.summary.total += 1;
  }

  const { jsonPath, mdPath } = writeReports(report, outDir);
  console.log(`\n[flint-qa] Summary: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed`);
  console.log(`[flint-qa] Markdown report: ${mdPath}`);
  console.log(`[flint-qa] JSON report:     ${jsonPath}`);

  if (!opts.keepSandbox && opts.outDir.startsWith(sandboxRoot)) {
    // Keep report directory when outDir lives inside sandboxRoot, remove only temp dirs.
    for (const entry of fs.readdirSync(sandboxRoot)) {
      if (entry === 'report') continue;
      fs.rmSync(path.join(sandboxRoot, entry), { recursive: true, force: true });
    }
  } else if (!opts.keepSandbox) {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }

  process.exit(report.summary.failed === 0 ? 0 : 1);
}

main();
