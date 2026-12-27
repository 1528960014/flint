import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  isDaemonNotificationFrame,
  isDaemonResponseFrame,
  type HostEventEnvelope,
} from './protocol.ts';
import {
  augmentMacosGuiPath,
  buildDaemonSpawnEnv,
  createNdjsonLineSplitter,
  DaemonRpcError,
  FlintDaemonClient,
  MAX_DAEMON_LINE_BYTES,
  resolveBundledNodeBin,
} from './daemonClient.ts';

const MOCK_DAEMON_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write('not-valid-json-banner\\n');
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0',
  method: 'host/event',
  params: { event: 'flint://daemon-ready', payload: { pid: process.pid, parentPid: process.env.FLINT_PARENT_PID } },
}) + '\\n');
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'echo') {
    // Emit split JSON across two chunks to test chunked NDJSON reassembly.
    const raw = JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { echoed: req.params },
    }) + '\\n';
    const mid = Math.floor(raw.length / 2);
    process.stdout.write(raw.slice(0, mid));
    setTimeout(() => process.stdout.write(raw.slice(mid)), 5);
  } else if (req.method === 'slipwing_browser_connect' && !req.params?.waitForApproval) {
    setTimeout(() => process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id, result: 'approved',
    }) + '\\n'), 80);
  } else if (req.method === 'fail') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: 'Command failed', data: 'bad-arg' },
    }) + '\\n');
  } else if (req.method === 'fail_structured') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      error: {
        code: -32001,
        message: 'External source failed',
        data: { code: 'host_unavailable', detail: 'Remote bridge missing', retryable: false },
      },
    }) + '\\n');
  } else if (req.method === 'crash_mid_request') {
    process.exit(42);
  } else if (req.method === 'daemon_shutdown') {
    process.exit(0);
  } else if (req.method === 'hang') {
    // Intentionally never respond so shutdown / timeout behavior can be verified.
  } else if (req.method === 'oversize') {
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { blob: 'x'.repeat(2048) } }) + '\\n',
    );
  }
});
`;

test('protocol frame guards classify response and notification envelopes', () => {
  assert.equal(
    isDaemonNotificationFrame({
      jsonrpc: '2.0',
      method: 'host/event',
      params: { event: 'terminal_event', payload: { data: 'ok' } },
    }),
    true,
  );
  assert.equal(isDaemonNotificationFrame({ jsonrpc: '2.0', id: '1', result: {} }), false);
  assert.equal(isDaemonResponseFrame({ jsonrpc: '2.0', id: 'req-1', result: 42 }), true);
  assert.equal(
    isDaemonResponseFrame({
      jsonrpc: '2.0',
      method: 'host/event',
      params: { event: 'x', payload: null },
    }),
    false,
  );
});

test('createNdjsonLineSplitter handles split UTF-8 chunks, CRLF, flush, and max line limit', () => {
  const lines: string[] = [];
  const overflows: number[] = [];
  const splitter = createNdjsonLineSplitter(
    line => lines.push(line),
    limit => overflows.push(limit),
    16,
  );

  // Split multi-byte UTF-8 emoji '🚀' (4 bytes) across two chunks + CRLF
  const line1 = Buffer.from('{"a":"🚀"}\r\n', 'utf8');
  splitter.push(line1.subarray(0, 7));
  splitter.push(line1.subarray(7));
  assert.deepEqual(lines, ['{"a":"🚀"}']);

  // Oversized line (> 16 bytes) should trigger overflow and recover on next newline
  splitter.push(Buffer.from('0123456789abcdef0123456789\n{"ok":1}\n', 'utf8'));
  assert.deepEqual(overflows, [16]);
  assert.deepEqual(lines, ['{"a":"🚀"}', '{"ok":1}']);

  // Flush final unterminated line
  splitter.push(Buffer.from('{"tail":2}', 'utf8'));
  splitter.flush();
  assert.deepEqual(lines, ['{"a":"🚀"}', '{"ok":1}', '{"tail":2}']);
});

test('FlintDaemonClient handles JSON-RPC invoke, structured DaemonRpcError, split/malformed NDJSON, FLINT_PARENT_PID, and restart', async () => {
  const events: HostEventEnvelope[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    requestTimeoutMs: 5_000,
    onHostEvent: envelope => {
      events.push(envelope);
    },
    onLog: (level, message) => {
      logs.push({ level, message });
    },
  });

  client.start();
  assert.equal(client.isRunning(), true);

  try {
    const res = await client.invoke<{ echoed: { hello: string } }>('echo', { hello: 'world' });
    assert.deepEqual(res, { echoed: { hello: 'world' } });

    await assert.rejects(
      () => client.invoke('fail'),
      err => err instanceof DaemonRpcError && err.code === -32000 && err.data === 'bad-arg' && /Command failed: bad-arg/.test(err.message),
    );

    await assert.rejects(
      () => client.invoke('fail_structured'),
      err =>
        err instanceof DaemonRpcError &&
        err.code === -32001 &&
        (err.data as { code?: string })?.code === 'host_unavailable',
    );

    assert.equal(events.length >= 1, true);
    assert.equal(events[0].event, 'flint://daemon-ready');
    assert.equal(
      (events[0].payload as { parentPid?: string })?.parentPid,
      String(process.pid),
    );
    assert.equal(
      logs.some(l => l.level === 'warn' && l.message.includes('Ignored non-JSON stdout line')),
      true,
    );

    const hanging = client.invoke('hang');
    client.stop();
    await assert.rejects(() => hanging, /shutting down/);
    assert.equal(client.isRunning(), false);

    // Restart after stop must succeed cleanly
    client.start();
    assert.equal(client.isRunning(), true);
    const resAfterRestart = await client.invoke<{ echoed: { restarted: boolean } }>('echo', {
      restarted: true,
    });
    assert.deepEqual(resAfterRestart, { echoed: { restarted: true } });
  } finally {
    client.stop();
  }
});

test('FlintDaemonClient clears isRunning() on ENOENT spawn error', async () => {
  const logs: string[] = [];
  const client = new FlintDaemonClient({
    binaryPath: path.join(os.tmpdir(), `nonexistent-flint-daemon-${Date.now()}`),
    requestTimeoutMs: 1_000,
    onHostEvent: () => {},
    onLog: (_level, msg) => logs.push(msg),
  });

  client.start();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(client.isRunning(), false);
  assert.equal(logs.some(m => m.includes('process error')), true);
  await assert.rejects(() => client.invoke('daemon_ping'), /not running/);
});

test('FlintDaemonClient cleans up pending request on timeout', async () => {
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    requestTimeoutMs: 60,
    onHostEvent: () => {},
  });

  client.start();
  try {
    await assert.rejects(() => client.invoke('hang'), /timed out after 60ms/);
    // Only the hanging request is under test; the mock process may still be
    // starting on a loaded host when that 60ms timer fires.
    const ok = await client.invoke<{ echoed: { ok: boolean } }>('echo', { ok: true }, 5_000);
    assert.deepEqual(ok, { echoed: { ok: true } });
  } finally {
    client.stop();
  }
});

test('Chrome approval outlives the ordinary IPC timeout without relaxing unrelated commands', async () => {
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    requestTimeoutMs: 20,
    onHostEvent: () => {},
  });
  client.start();
  try {
    assert.equal(await client.invoke('slipwing_browser_connect'), 'approved');
    await assert.rejects(client.invoke('hang'), /timed out after 20ms/);
  } finally {
    await client.stopAndWait();
  }
});

test('the Chrome RPC timer gives the 125s daemon deadline time to return, but is still bounded', async t => {
  const client = new FlintDaemonClient({
    binaryPath: process.execPath, args: ['-e', MOCK_DAEMON_SCRIPT], onHostEvent: () => {},
  });
  client.start();
  try {
    await client.invoke('echo', {}, 5_000);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let pending = true;
    const approval = client.invoke('slipwing_browser_connect', { waitForApproval: true })
      .finally(() => { pending = false; });
    const rejected = assert.rejects(approval, /timed out after 130000ms/);
    t.mock.timers.tick(125_000);
    await Promise.resolve();
    assert.equal(pending, true);
    t.mock.timers.tick(5_000);
    await rejected;
  } finally {
    t.mock.timers.reset();
    await client.stopAndWait();
  }
});

for (const graceMs of [0, 80]) {
  test(`Windows forced daemon shutdown releases a descendant's listener (grace=${graceMs})`,
    { skip: process.platform !== 'win32', timeout: 20_000 }, async () => {
      // No real daemon, Chrome, or user-owned processes. The fixture ignores
      // daemon_shutdown/EOF, and self-expires even if the assertion fails.
      const listener = `
        const server = require('node:net').createServer();
        server.listen(0, '127.0.0.1', () => console.log(server.address().port));
        setTimeout(() => process.exit(), 15000).unref();
      `;
      const wrapper = `
        const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(listener)}],
          { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        const port = new Promise(resolve => require('node:readline').createInterface({input: child.stdout})
          .once('line', line => resolve(Number(line))));
        require('node:readline').createInterface({input: process.stdin}).on('line', async line => {
          const req = JSON.parse(line);
          if (req.method === 'port') console.log(JSON.stringify({jsonrpc: '2.0', id: req.id, result: await port}));
        });
      `;
      const client = new FlintDaemonClient({ binaryPath: process.execPath, args: ['-e', wrapper],
        onHostEvent: () => {}, requestTimeoutMs: 5_000 });
      client.start();
      try {
        const port = await client.invoke<number>('port');
        assert.ok(port > 0);
        await client.stopAndWait(graceMs);
        const probe = createServer();
        await new Promise<void>((resolve, reject) => {
          probe.once('error', reject);
          probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
        });
      } finally {
        await client.stopAndWait(0);
      }
    });
}

test('FlintDaemonClient rejects pending requests when daemon exits mid-request', async () => {
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    requestTimeoutMs: 5_000,
    onHostEvent: () => {},
  });

  client.start();
  try {
    const req = client.invoke('crash_mid_request');
    await assert.rejects(() => req, /exited unexpectedly/);
    assert.equal(client.isRunning(), false);
  } finally {
    client.stop();
  }
});

test('FlintDaemonClient handles stdin write errors cleanly without crashing', async () => {
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    requestTimeoutMs: 5_000,
    onHostEvent: () => {},
  });

  client.start();
  try {
    // Wait briefly for child to start, then forcefully destroy stdin stream to trigger write error.
    await client.invoke('echo', { warmup: true });
    const proc = (client as unknown as { process: { stdin: NodeJS.WritableStream & { destroy: (err?: Error) => void } } }).process;
    proc.stdin.destroy(new Error('Simulated EPIPE'));
    await assert.rejects(
      () => client.invoke('echo', { afterDestroy: true }),
      /stdin is closed|Failed to write command|not running/,
    );
  } finally {
    client.stop();
  }
});

test('FlintDaemonClient uses 64 MiB line limit and fails fast on oversized response frames', async () => {
  assert.equal(MAX_DAEMON_LINE_BYTES, 64 * 1024 * 1024);

  const logs: string[] = [];
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    requestTimeoutMs: 5_000,
    maxLineBytes: 512,
    onHostEvent: () => {},
    onLog: (_level, msg) => logs.push(msg),
  });

  client.start();
  try {
    await assert.rejects(
      () => client.invoke('oversize'),
      /exceeded maximum line size \(512 bytes\)/,
    );
    assert.equal(logs.some(m => m.includes('exceeded 512 bytes')), true);

    // Subsequent normal requests still succeed after overflow recovery
    const ok = await client.invoke<{ echoed: { afterOverflow: boolean } }>('echo', {
      afterOverflow: true,
    });
    assert.deepEqual(ok, { echoed: { afterOverflow: true } });
  } finally {
    client.stop();
  }
});

test(
  'FlintDaemonClient talks end-to-end with the compiled Rust flint-daemon binary',
  { skip: !process.env.FLINT_DAEMON_BIN },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-daemon-e2e-'));
    const dataDir = path.join(tempRoot, 'data');
    const workspaceDir = path.join(tempRoot, 'demo-workspace');
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# Flint Demo\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');

    const profile = path.join(tempRoot, 'profile');
    const env: Record<string, string> = {
      FLINT_DATA_DIR: dataDir,
      FLINT_CONFIG_PATH: path.join(dataDir, 'config', 'app.json'),
      FLINT_HOME_DIR: path.join(tempRoot, 'flint-home'),
      OPENBITFUN_USER_ROOT: dataDir,
      OPENBITFUN_HOME: path.join(tempRoot, 'flint-home'),
      OPENBITFUN_E2E_STORAGE_GUARD: '1',
      HOME: profile,
      USERPROFILE: profile,
      APPDATA: path.join(profile, 'roaming'),
      LOCALAPPDATA: path.join(profile, 'local'),
      XDG_CONFIG_HOME: path.join(profile, 'config'),
      XDG_DATA_HOME: path.join(profile, 'data'),
      XDG_CACHE_HOME: path.join(profile, 'cache'),
    };
    if (process.platform === 'win32') {
      const { root } = path.parse(profile);
      env.HOMEDRIVE = root.slice(0, -1);
      env.HOMEPATH = path.sep + path.relative(root, profile);
    }
    for (const dir of [profile, env.APPDATA, env.LOCALAPPDATA]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const events: HostEventEnvelope[] = [];
    const client = new FlintDaemonClient({
      binaryPath: process.env.FLINT_DAEMON_BIN,
      args: ['--stdio'],
      env,
      requestTimeoutMs: 5_000,
      onHostEvent: envelope => {
        events.push(envelope);
      },
    });

    client.start();
    try {
      const ping = await client.invoke<{ pong: boolean; protocolVersion: number }>('daemon_ping');
      assert.equal(ping.pong, true);
      assert.equal(ping.protocolVersion, 1);

      const version = await client.invoke<string>('get_app_version');
      assert.equal(typeof version, 'string');
      assert.equal(version.length > 0, true);

      const info = await client.invoke<{ platform: string; arch: string }>('get_system_info');
      assert.equal(typeof info.platform, 'string');
      assert.equal(typeof info.arch, 'string');

      const exists = await client.invoke<boolean>('check_path_exists', {
        request: { path: workspaceDir },
      });
      assert.equal(exists, true);

      // Config: missing path returns expected ConfigAPI / tauri-adapter error.
      await assert.rejects(
        () =>
          client.invoke('get_config', {
            request: { path: 'appearance.selection', skipRetryOnNotFound: true },
          }),
        /Config path not found: 'appearance\.selection'/,
      );

      // Config: set nested dot-path, read back, and observe `config://changed`.
      await client.invoke('set_config', {
        request: {
          path: 'appearance.selection',
          value: { theme: 'flint-midnight', fontSize: 14 },
        },
      });
      const theme = await client.invoke<string>('get_config', {
        request: { path: 'appearance.selection.theme' },
      });
      assert.equal(theme, 'flint-midnight');

      const allConfig = await client.invoke<{ appearance: { selection: { fontSize: number } } }>(
        'get_all_config',
      );
      assert.equal(allConfig.appearance.selection.fontSize, 14);

      // I18n: default config + language round-trip backed by `app.language`.
      const initialI18n = await client.invoke<{
        currentLanguage: string;
        fallbackLanguage: string;
        autoDetect: boolean;
      }>('get_i18n_config');
      assert.equal(initialI18n.currentLanguage, 'zh-CN');
      assert.equal(initialI18n.fallbackLanguage, 'en-US');

      const switchMsg = await client.invoke<string>('i18n_set_language', {
        request: { language: 'en-US' },
      });
      assert.equal(switchMsg, 'Language switched to: en-US');

      const updatedI18n = await client.invoke<{ currentLanguage: string }>('i18n_get_config');
      assert.equal(updatedI18n.currentLanguage, 'en-US');
      const appLang = await client.invoke<string>('get_config', {
        request: { path: 'app.language' },
      });
      assert.equal(appLang, 'en-US');

      const supported = await client.invoke<Array<{ id: string }>>('i18n_get_supported_languages');
      assert.equal(supported.some(l => l.id === 'zh-CN'), true);
      assert.equal(supported.some(l => l.id === 'en-US'), true);

      // Workspace: open, list opened/active, list directory children, read file, close.
      const openedWs = await client.invoke<{
        id: string;
        name: string;
        rootPath: string;
        isAvailable: boolean;
      }>('open_workspace', {
        request: { path: workspaceDir, createLocal: true },
      });
      assert.equal(openedWs.name, 'demo-workspace');
      assert.equal(openedWs.isAvailable, true);

      const openedList = await client.invoke<Array<{ id: string; name: string }>>(
        'get_opened_workspaces',
        { request: {} },
      );
      assert.equal(openedList.length, 1);
      assert.equal(openedList[0].id, openedWs.id);

      const activeWs = await client.invoke<{ id: string } | null>('get_active_workspace', {
        request: {},
      });
      assert.equal(activeWs?.id, openedWs.id);

      const children = await client.invoke<
        Array<{ name: string; isDirectory: boolean; extension: string | null }>
      >('list_directory_children', {
        request: { path: workspaceDir },
      });
      assert.equal(children.length, 2);
      assert.equal(children[0].name, 'src');
      assert.equal(children[0].isDirectory, true);
      assert.equal(children[1].name, 'README.md');
      assert.equal(children[1].isDirectory, false);
      assert.equal(children[1].extension, 'md');

      const readmeContent = await client.invoke<string>('read_file_content', {
        request: { workspaceId: openedWs.id, filePath: 'README.md' },
      });
      assert.equal(readmeContent, '# Flint Demo\n');

      // Filesystem & Search: atomic write, metadata, file tree, filename & content search, rename, delete.
      const draftPath = path.join(workspaceDir, 'src', 'daemon_probe.ts');
      await client.invoke('write_file_content', {
        request: {
          filePath: draftPath,
          content: 'export const FLINT_DAEMON_MARKER = "electron-rust-e2e";\n',
        },
      });
      const draftMeta = await client.invoke<{ isFile: boolean; size: number; isRemote: boolean }>(
        'get_file_metadata',
        { request: { filePath: draftPath } },
      );
      assert.equal(draftMeta.isFile, true);
      assert.equal(draftMeta.size > 0, true);
      assert.equal(draftMeta.isRemote, false);

      const tree = await client.invoke<Array<{ name: string; isDirectory: boolean }>>('get_file_tree', {
        request: { rootPath: workspaceDir, maxDepth: 3 },
      });
      assert.equal(tree.length, 1);
      assert.equal(tree[0].name, 'demo-workspace');
      assert.equal(tree[0].isDirectory, true);

      const nameHits = await client.invoke<{ results: Array<{ name: string }> }>('search_files_by_name', {
        request: { rootPath: workspaceDir, pattern: 'daemon_probe' },
      });
      assert.equal(nameHits.results.some(hit => hit.name === 'daemon_probe.ts'), true);

      const contentHits = await client.invoke<{
        results: Array<{ name: string; matchType: string; lineNumber: number }>;
      }>('search_files_content', {
        request: { rootPath: workspaceDir, pattern: 'FLINT_DAEMON_MARKER' },
      });
      assert.equal(contentHits.results.length, 1);
      assert.equal(contentHits.results[0].name, 'daemon_probe.ts');
      assert.equal(contentHits.results[0].matchType, 'content');
      assert.equal(contentHits.results[0].lineNumber, 1);

      const renamedPath = path.join(workspaceDir, 'src', 'daemon_probe_renamed.ts');
      await client.invoke('rename_file', {
        request: { oldPath: draftPath, newPath: renamedPath },
      });
      assert.equal(
        await client.invoke<boolean>('check_file_exists', { request: { filePath: renamedPath } }),
        true,
      );
      await client.invoke('delete_file', { request: { filePath: renamedPath } });
      assert.equal(
        await client.invoke<boolean>('check_file_exists', { request: { filePath: renamedPath } }),
        false,
      );

      // Git: initialize repo, stage, commit, log, branch create, read blob at HEAD.
      execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Flint E2E'], { cwd: workspaceDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'e2e@flint.local'], { cwd: workspaceDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: workspaceDir, stdio: 'ignore' });

      const isRepo = await client.invoke<boolean>('git_is_repository', {
        request: { workspaceId: openedWs.id },
      });
      assert.equal(isRepo, true);

      const gitStatusBefore = await client.invoke<{ untracked: string[] }>('git_get_status', {
        request: { workspaceId: openedWs.id },
      });
      assert.equal(gitStatusBefore.untracked.length >= 2, true);

      await client.invoke('git_add_files', {
        request: { repositoryPath: workspaceDir, params: { files: ['README.md', 'src/index.ts'] } },
      });
      const commitRes = await client.invoke<{ success: boolean }>('git_commit', {
        request: { repositoryPath: workspaceDir, params: { message: 'feat: initial daemon e2e commit' } },
      });
      assert.equal(commitRes.success, true);

      const commits = await client.invoke<Array<{ message: string; short_hash: string }>>('git_get_commits', {
        request: { repositoryPath: workspaceDir, params: { max_count: 5 } },
      });
      assert.equal(commits.length, 1);
      assert.match(commits[0].message, /initial daemon e2e commit/);

      await client.invoke('git_create_branch', {
        request: { repositoryPath: workspaceDir, branchName: 'feat/daemon-e2e' },
      });
      const branches = await client.invoke<Array<{ name: string }>>('git_get_branches', {
        request: { repositoryPath: workspaceDir },
      });
      assert.equal(branches.some(b => b.name === 'feat/daemon-e2e'), true);

      const blobAtHead = await client.invoke<string>('git_get_file_content', {
        request: { repositoryPath: workspaceDir, filePath: 'README.md', commit: 'HEAD' },
      });
      assert.equal(blobAtHead, '# Flint Demo\n');

      // Sessions: create, save turn, load turns, update title, search, archive, delete + host events.
      const createdSession = await client.invoke<{ sessionId: string }>('create_session', {
        request: {
          workspaceId: openedWs.id,
          workspacePath: workspaceDir,
          sessionName: 'Electron E2E Chat',
          agentType: 'agentic',
        },
      });
      assert.equal(typeof createdSession.sessionId, 'string');

      await client.invoke('save_session_turn', {
        request: {
          workspaceId: openedWs.id,
          workspacePath: workspaceDir,
          turnData: {
            turnId: 'turn-1',
            turnIndex: 0,
            sessionId: createdSession.sessionId,
            timestamp: Date.now(),
            userMessage: {
              id: 'msg-1',
              content: 'Verify flint-daemon session persistence token ALPHA99',
              timestamp: Date.now(),
            },
            modelRounds: [],
            status: 'completed',
          },
        },
      });
      const turns = await client.invoke<Array<{ turnId: string }>>('load_session_turns', {
        request: { workspaceId: openedWs.id, sessionId: createdSession.sessionId },
      });
      assert.equal(turns.length, 1);
      assert.equal(turns[0].turnId, 'turn-1');

      const sessionSearch = await client.invoke<{ hits: Array<{ sessionId: string }> }>(
        'search_session_content',
        { request: { workspaceId: openedWs.id, query: 'ALPHA99' } },
      );
      assert.equal(
        sessionSearch.hits.some(hit => hit.sessionId === createdSession.sessionId),
        true,
      );

      await client.invoke('archive_session', {
        request: { workspaceId: openedWs.id, sessionId: createdSession.sessionId },
      });
      const archived = await client.invoke<Array<{ sessionId: string }>>('list_archived_sessions', {
        request: { workspaceId: openedWs.id },
      });
      assert.equal(archived.some(s => s.sessionId === createdSession.sessionId), true);

      await client.invoke('delete_persisted_session', {
        request: { workspaceId: openedWs.id, sessionId: createdSession.sessionId },
      });

      // System, Runtime Capabilities & Account Identity.
      const gitCmdProbe = await client.invoke<{ exists: boolean; path: string | null }>(
        'check_command_exists',
        { request: { command: 'git' } },
      );
      assert.equal(gitCmdProbe.exists, true);
      assert.equal(typeof gitCmdProbe.path, 'string');

      const runtimeCaps = await client.invoke<Array<{ command: string; available: boolean }>>(
        'get_runtime_capabilities',
        { request: { commands: ['node'] } },
      );
      assert.equal(runtimeCaps.length, 1);
      assert.equal(runtimeCaps[0].command, 'node');

      await client.invoke('update_app_status', {
        request: { status: { isInitialized: true, hasError: false } },
      });
      const appState = await client.invoke<{ status: { isInitialized: boolean; hasError: boolean } }>(
        'get_app_state',
      );
      assert.equal(appState.status.isInitialized, true);
      assert.equal(appState.status.hasError, false);

      const acctStatus = await client.invoke<{ logged_in: boolean }>('account_status');
      assert.equal(acctStatus.logged_in, false);
      const authStart = await client.invoke<{ transactionId: string; authorizationUrl: string }>(
        'account_github_start',
      );
      assert.equal(authStart.transactionId.length > 0, true);
      assert.equal(new URL(authStart.authorizationUrl).protocol.startsWith('http'), true);

      // Wave 3B-3 Pack 1: Terminal shells & one-shot command execution.
      const shells = await client.invoke<Array<{ shell_type?: string; shellType?: string }>>(
        'terminal_get_shells',
      );
      assert.equal(Array.isArray(shells) && shells.length >= 1, true);
      const execOut = await client.invoke<{ exitCode?: number; exit_code?: number; output?: string }>(
        'terminal_execute',
        { request: { command: 'echo FLINT_TERMINAL_OK', cwd: workspaceDir, timeoutMs: 5000 } },
      );
      assert.equal(execOut.exitCode ?? execOut.exit_code, 0);
      assert.match(execOut.output ?? '', /FLINT_TERMINAL_OK/);

      // Wave 3B-3 Pack 2: Extensions (MCP + Subagents + Skills).
      await client.invoke('add_mcp_server', {
        request: {
          serverId: 'e2e-mcp',
          name: 'E2E MCP Server',
          command: 'node',
          args: ['-v'],
        },
      });
      const mcpServers = await client.invoke<Array<{ id: string }>>('get_mcp_servers');
      assert.equal(mcpServers.some(s => s.id === 'e2e-mcp'), true);
      const subagents = await client.invoke<Array<{ id?: string; name?: string }>>('list_subagents', {
        request: { workspacePath: workspaceDir },
      });
      assert.equal(Array.isArray(subagents) && subagents.length >= 1, true);

      // Wave 3B-3 Pack 3: Flint Native Stores (Memory 2.0 + Durable Items + Super-Agent + Cron).
      const createdItem = await client.invoke<{ id: string; title: string }>('flint_item_create', {
        request: {
          title: 'Electron Daemon Wave 3B-3 E2E Item',
          description: 'End-to-end verification item',
          workspacePath: workspaceDir,
        },
      });
      assert.equal(createdItem.title, 'Electron Daemon Wave 3B-3 E2E Item');
      const itemsList = await client.invoke<Array<{ id: string }>>('flint_item_list');
      assert.equal(itemsList.some(item => item.id === createdItem.id), true);

      const superOverview = await client.invoke<{ chiefConfig?: unknown; chief_config?: unknown }>(
        'flint_super_agent_overview',
      );
      assert.equal(superOverview !== null && typeof superOverview === 'object', true);

      // Wave 3B-3 Pack 4: AI Tools (Diff + Token Usage + Worktree).
      const diffRes = await client.invoke<{ hunks?: unknown[]; unifiedDiff?: string; unified_diff?: string }>(
        'compute_diff',
        {
          request: {
            oldContent: 'alpha\nbeta\n',
            newContent: 'alpha\ngamma\n',
          },
        },
      );
      assert.equal(
        (diffRes.unifiedDiff ?? diffRes.unified_diff ?? '').includes('+gamma') ||
          (Array.isArray(diffRes.hunks) && diffRes.hunks.length >= 1),
        true,
      );

      await client.invoke('record_token_usage', {
        request: {
          modelConfigId: 'e2e-model',
          effectiveModelName: 'gemini-e2e',
          sessionId: 'e2e-session',
          inputTokens: 120,
          outputTokens: 45,
        },
      });
      const tokenStats = await client.invoke<{ totalTokens?: number; total_tokens?: number }>(
        'get_token_usage_statistics',
      );
      assert.equal((tokenStats.totalTokens ?? tokenStats.total_tokens ?? 0) >= 165, true);

      // Wave 4 AI Kernel: presets discovery, live kernel session open, tree & permission mode.
      const kernelPresets = await client.invoke<Array<{ id: string }>>('flint_kernel_list_presets', {
        request: { workspacePath: workspaceDir },
      });
      assert.equal(kernelPresets.some(p => p.id === 'standard'), true);

      const kernelSession = await client.invoke<{ sessionId: string; presetId: string }>(
        'flint_kernel_open_session',
        {
          request: {
            sessionId: 'e2e-kernel-session',
            workspacePath: workspaceDir,
            presetId: 'standard',
          },
        },
      );
      assert.equal(kernelSession.sessionId, 'e2e-kernel-session');
      assert.equal(kernelSession.presetId, 'standard');

      const kernelSessions = await client.invoke<Array<{ sessionId: string }>>(
        'flint_kernel_list_sessions',
      );
      assert.equal(kernelSessions.some(s => s.sessionId === 'e2e-kernel-session'), true);

      await client.invoke('close_workspace', {
        request: { workspaceId: openedWs.id },
      });
      const openedAfterClose = await client.invoke<Array<{ id: string }>>('get_opened_workspaces');
      assert.equal(openedAfterClose.length, 0);
      const recentAfterClose = await client.invoke<Array<{ id: string }>>('get_recent_workspaces');
      assert.equal(recentAfterClose.length, 1);
      assert.equal(recentAfterClose[0].id, openedWs.id);

      // Wave 5 packs: chat_ai, infra_ext, remote_spark_voice end-to-end spot checks
      const modelCatalog = (await client.invoke('get_ai_model_catalog')) as {
        version: number;
        models: unknown[];
      };
      assert.equal(modelCatalog.version, 1);
      assert.ok(Array.isArray(modelCatalog.models));

      const routingStatus = (await client.invoke('get_model_routing_status')) as {
        apiVersion: number; available: boolean; ready: boolean; mode: string; issue: string;
      };
      assert.equal(routingStatus.apiVersion, 1);
      assert.equal(routingStatus.available, false);
      assert.equal(routingStatus.ready, false);
      assert.equal(routingStatus.mode, 'manual');
      assert.match(routingStatus.issue, /unavailable/i);

      const extScm = (await client.invoke('get_external_source_control_snapshot')) as {
        schemaVersion: number; status: string; code: string; supportedCommands: string[];
        hostCapabilities: { canExecuteExternalAssets: boolean };
      };
      assert.equal(extScm.schemaVersion, 1);
      assert.equal(extScm.status, 'unsupported');
      assert.equal(extScm.code, 'host_capability_unavailable');
      assert.deepEqual(extScm.supportedCommands, []);
      assert.equal(extScm.hostCapabilities.canExecuteExternalAssets, false);

      const updateStatus = (await client.invoke('app_update_get_status')) as {
        currentVersion?: string;
      };
      assert.ok(typeof updateStatus.currentVersion === 'string');

      const sshSaved = (await client.invoke('ssh_list_saved_connections')) as unknown[];
      assert.ok(Array.isArray(sshSaved));

      const voiceCatalog = (await client.invoke('flint_voice_get_catalog')) as {
        models?: unknown[];
      };
      assert.ok(Array.isArray(voiceCatalog.models));

      const remoteStatus = (await client.invoke('remote_connect_status')) as {
        relay_connected?: boolean;
      };
      assert.equal(typeof remoteStatus.relay_connected, 'boolean');

      await client.invoke('daemon_emit_test_event', {
        event: 'flint://e2e-rust-to-electron',
        payload: { ok: true, seq: 42 },
      });

      // Give the async broadcast task a brief tick to flush stdout.
      await new Promise(resolve => setTimeout(resolve, 40));

      assert.equal(
        events.some(e => e.event === 'flint://daemon-ready'),
        true,
      );
      assert.equal(
        events.some(
          e =>
            e.event === 'config://changed' &&
            (e.payload as { path?: string } | null)?.path === 'appearance.selection',
        ),
        true,
      );
      assert.equal(
        events.some(
          e =>
            e.event === 'flint://e2e-rust-to-electron' &&
            (e.payload as { ok?: boolean; seq?: number } | null)?.seq === 42,
        ),
        true,
      );
      assert.equal(
        events.some(e => e.event === 'agentic://session-created'),
        true,
      );
      assert.equal(
        events.some(e => e.event === 'agentic://session-deleted'),
        true,
      );
      assert.equal(
        events.some(e => e.event === 'app://status-changed'),
        true,
      );
    } finally {
      client.stop();
      await new Promise(resolve => setTimeout(resolve, 80));
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Ignore transient Windows directory lock after child process teardown.
      }
    }
  },
);

test('FlintDaemonClient stopAndWait resolves immediately when stopped, awaits graceful exit, and force-kills hung daemons after graceMs', async () => {
  // 1. Not running -> resolves immediately
  const idleClient = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    onHostEvent: () => {},
  });
  await idleClient.stopAndWait(100);
  assert.equal(idleClient.getConnectionState(), 'stopped');

  // 2. Graceful daemon_shutdown exit + concurrent stopAndWait sharing
  const gracefulClient = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    onHostEvent: () => {},
  });
  gracefulClient.start();
  await gracefulClient.invoke('echo', { ok: true });
  const t0 = Date.now();
  await Promise.all([gracefulClient.stopAndWait(3_000), gracefulClient.stopAndWait(3_000)]);
  assert.equal(gracefulClient.isRunning(), false);
  assert.equal(Date.now() - t0 < 2_500, true);

  // 3. Hung daemon ignoring daemon_shutdown is force-killed after graceMs
  const IGNORES_SHUTDOWN_SCRIPT = `
    setInterval(() => {}, 10000);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'host/event',
      params: { event: 'flint://daemon-ready', payload: {} },
    }) + '\\n');
  `;
  const hungClient = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', IGNORES_SHUTDOWN_SCRIPT],
    onHostEvent: () => {},
  });
  hungClient.start();
  await new Promise(resolve => setTimeout(resolve, 60));
  const t1 = Date.now();
  await hungClient.stopAndWait(120);
  const elapsed = Date.now() - t1;
  assert.equal(hungClient.isRunning(), false);
  assert.equal(elapsed >= 100, true);
  assert.equal(elapsed < 2_000, true);
});

test('augmentMacosGuiPath and buildDaemonSpawnEnv enrich minimal launchd PATH on darwin', () => {
  const enriched = augmentMacosGuiPath('/usr/bin:/bin:/usr/sbin:/sbin', '/Users/tester');
  const parts = enriched.split(':');
  assert.equal(parts[0], '/usr/bin');
  assert.equal(parts.includes('/opt/homebrew/bin'), true);
  assert.equal(parts.includes('/usr/local/bin'), true);
  assert.equal(parts.includes('/Users/tester/.cargo/bin'), true);
  assert.equal(parts.includes('/Users/tester/.local/bin'), true);
  assert.equal(new Set(parts).size, parts.length);

  const macEnv = buildDaemonSpawnEnv({
    platform: 'darwin',
    baseEnv: { PATH: '/usr/bin:/bin', HOME: '/Users/tester' },
  });
  assert.equal(macEnv.PATH?.includes('/opt/homebrew/bin'), true);

  const winEnv = buildDaemonSpawnEnv({
    platform: 'win32',
    baseEnv: { PATH: 'C:\\Windows\\System32' },
  });
  assert.equal(winEnv.PATH, 'C:\\Windows\\System32');
});

test('resolveBundledNodeBin and buildDaemonSpawnEnv locate bundled Node across packaged layouts and preserve overrides', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-bundled-node-'));
  try {
    const winResources = path.join(root, 'win-app', 'resources');
    const winNodeDir = path.join(winResources, 'node');
    fs.mkdirSync(winNodeDir, { recursive: true });
    const winNode = path.join(winNodeDir, 'node.exe');
    fs.writeFileSync(winNode, 'stub');
    const winDaemon = path.join(winResources, 'bin', 'flint-daemon.exe');

    assert.equal(
      resolveBundledNodeBin({ platform: 'win32', resourcesPath: winResources, binaryPath: winDaemon }),
      winNode,
    );
    assert.equal(
      resolveBundledNodeBin({ platform: 'win32', binaryPath: winDaemon }),
      winNode,
    );
    const spawnedWin = buildDaemonSpawnEnv({
      platform: 'win32',
      resourcesPath: winResources,
      binaryPath: winDaemon,
      baseEnv: {},
    });
    assert.equal(spawnedWin.FLINT_NODE_BIN, winNode);

    const overridden = buildDaemonSpawnEnv({
      platform: 'win32',
      resourcesPath: winResources,
      binaryPath: winDaemon,
      baseEnv: { FLINT_NODE_BIN: 'D:\\custom\\node.exe' },
    });
    assert.equal(overridden.FLINT_NODE_BIN, 'D:\\custom\\node.exe');

    const macResources = path.join(root, 'Flint.app', 'Contents', 'Resources');
    const macNodeDir = path.join(macResources, 'node');
    fs.mkdirSync(macNodeDir, { recursive: true });
    const macNode = path.join(macNodeDir, 'node');
    fs.writeFileSync(macNode, 'stub');
    const macDaemon = path.join(macResources, 'bin', 'flint-daemon');

    assert.equal(
      resolveBundledNodeBin({ platform: 'darwin', resourcesPath: macResources, binaryPath: macDaemon }),
      macNode,
    );
    const spawnedMac = buildDaemonSpawnEnv({
      platform: 'darwin',
      resourcesPath: macResources,
      binaryPath: macDaemon,
      baseEnv: {},
    });
    assert.equal(spawnedMac.FLINT_NODE_BIN, macNode);

    // Non-standard / external sibling daemon must NOT probe parent `../node`
    const externalParentNodeDir = path.join(root, 'node');
    fs.mkdirSync(externalParentNodeDir, { recursive: true });
    fs.writeFileSync(path.join(externalParentNodeDir, 'node.exe'), 'untrusted');
    fs.writeFileSync(path.join(externalParentNodeDir, 'node'), 'untrusted');
    const externalDaemonDir = path.join(root, 'external-daemon');
    fs.mkdirSync(externalDaemonDir, { recursive: true });
    const externalDaemon = path.join(externalDaemonDir, 'flint-daemon.exe');
    assert.equal(
      resolveBundledNodeBin({ platform: 'win32', resourcesPath: '', binaryPath: externalDaemon }),
      undefined,
    );
    assert.equal(
      resolveBundledNodeBin({ platform: 'darwin', resourcesPath: '', binaryPath: externalDaemon }),
      undefined,
    );
    // Own-directory resources/node still resolves for non-standard layouts
    const externalOwnNodeDir = path.join(externalDaemonDir, 'resources', 'node');
    fs.mkdirSync(externalOwnNodeDir, { recursive: true });
    const externalOwnNode = path.join(externalOwnNodeDir, 'node.exe');
    fs.writeFileSync(externalOwnNode, 'own');
    assert.equal(
      resolveBundledNodeBin({ platform: 'win32', resourcesPath: '', binaryPath: externalDaemon }),
      externalOwnNode,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
