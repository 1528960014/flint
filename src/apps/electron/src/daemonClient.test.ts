import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  isDaemonNotificationFrame,
  isDaemonResponseFrame,
  type HostEventEnvelope,
} from './protocol.ts';
import { FlintDaemonClient } from './daemonClient.ts';

const MOCK_DAEMON_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0',
  method: 'host/event',
  params: { event: 'flint://daemon-ready', payload: { pid: process.pid } },
}) + '\\n');
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'echo') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: { echoed: req.params },
    }) + '\\n');
  } else if (req.method === 'fail') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: 'Command failed', data: 'bad-arg' },
    }) + '\\n');
  } else if (req.method === 'hang') {
    // Intentionally never respond so shutdown / timeout behavior can be verified.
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

test('FlintDaemonClient handles JSON-RPC invoke, error propagation, host events, and clean shutdown', async () => {
  const events: HostEventEnvelope[] = [];
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', MOCK_DAEMON_SCRIPT],
    requestTimeoutMs: 5_000,
    onHostEvent: envelope => {
      events.push(envelope);
    },
  });

  client.start();
  assert.equal(client.isRunning(), true);

  try {
    const res = await client.invoke<{ echoed: { hello: string } }>('echo', { hello: 'world' });
    assert.deepEqual(res, { echoed: { hello: 'world' } });

    await assert.rejects(
      () => client.invoke('fail'),
      /Command failed: bad-arg/,
    );

    assert.equal(events.length >= 1, true);
    assert.equal(events[0].event, 'flint://daemon-ready');

    const hanging = client.invoke('hang');
    client.stop();
    await assert.rejects(() => hanging, /shutting down/);
    assert.equal(client.isRunning(), false);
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

    const events: HostEventEnvelope[] = [];
    const client = new FlintDaemonClient({
      binaryPath: process.env.FLINT_DAEMON_BIN,
      args: ['--stdio'],
      env: { FLINT_DATA_DIR: dataDir },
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

      await client.invoke('close_workspace', {
        request: { workspaceId: openedWs.id },
      });
      const openedAfterClose = await client.invoke<Array<{ id: string }>>('get_opened_workspaces');
      assert.equal(openedAfterClose.length, 0);
      const recentAfterClose = await client.invoke<Array<{ id: string }>>('get_recent_workspaces');
      assert.equal(recentAfterClose.length, 1);
      assert.equal(recentAfterClose[0].id, openedWs.id);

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
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
