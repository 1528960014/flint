import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  APP_OWNED_SKIP_DIRS,
  USER_DATA_DIR_MARKERS,
  USER_DATA_FILE_MARKERS,
  detectUserDataInsideInstallDir,
  formatInstallDirGuardBlockDialog,
  isPathInsideOrEqual,
} from './installDirGuard.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');

function withTempDir(fn: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-install-guard-'));
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('allows a clean Flint install dir with sibling data roots and ignores app-owned resources/', () => {
  withTempDir(root => {
    const installDir = path.join(root, 'Flint');
    const siblingDataDir = path.join(root, 'FlintData', 'config');
    const siblingHomeDir = path.join(root, 'FlintData', 'user');

    fs.mkdirSync(path.join(installDir, 'resources', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(installDir, 'resources', 'web-ui', 'dist'), { recursive: true });
    fs.mkdirSync(path.join(installDir, 'locales'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'Flint.exe'), 'stub');
    // Even if bundled assets inside resources/ share a filename, app-owned dirs must never false-positive.
    fs.writeFileSync(path.join(installDir, 'resources', 'web-ui', 'dist', 'app.json'), '{}');

    fs.mkdirSync(path.join(siblingDataDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(siblingDataDir, 'config', 'app.json'), '{}');
    fs.mkdirSync(path.join(siblingHomeDir, 'personal_assistant'), { recursive: true });

    const res = detectUserDataInsideInstallDir(installDir, {
      dataRoots: [siblingDataDir, siblingHomeDir],
    });
    assert.deepEqual(res, { blocked: false });
  });
});

test('blocks when nested data/config/config/app.json is placed inside install dir', () => {
  withTempDir(root => {
    const installDir = path.join(root, 'Flint');
    const nestedAppJson = path.join(installDir, 'data', 'config', 'config', 'app.json');
    fs.mkdirSync(path.dirname(nestedAppJson), { recursive: true });
    fs.writeFileSync(nestedAppJson, '{"ai":{}}');

    const res = detectUserDataInsideInstallDir(installDir, { dataRoots: [] });
    assert.equal(res.blocked, true);
    if (res.blocked) {
      assert.equal(res.reason, 'user-data-marker');
      assert.equal(path.basename(res.matchedPath).toLowerCase(), 'app.json');
    }
  });
});

test('blocks when personal_assistant, workspace_data.json, or MEMORY.md live inside install dir', () => {
  withTempDir(root => {
    const cases: Array<{ name: string; setup: (dir: string) => void }> = [
      {
        name: 'personal_assistant dir',
        setup: dir => fs.mkdirSync(path.join(dir, 'data', 'user', 'personal_assistant'), { recursive: true }),
      },
      {
        name: 'workspace_data.json',
        setup: dir => {
          const p = path.join(dir, 'userdata', 'data', 'workspace_data.json');
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, '{}');
        },
      },
      {
        name: 'flint_super_agent.db',
        setup: dir => {
          const p = path.join(dir, 'data', 'flint_super_agent.db');
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, 'sqlite');
        },
      },
      {
        name: 'MEMORY.md',
        setup: dir => {
          const p = path.join(dir, 'user', 'memory', 'MEMORY.md');
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, '# mem');
        },
      },
      {
        name: 'electron-userdata dir',
        setup: dir => fs.mkdirSync(path.join(dir, 'profile', 'electron-userdata'), { recursive: true }),
      },
    ];

    for (const c of cases) {
      const installDir = path.join(root, c.name.replace(/\W+/g, '_'));
      fs.mkdirSync(installDir, { recursive: true });
      c.setup(installDir);
      const res = detectUserDataInsideInstallDir(installDir, { dataRoots: [] });
      assert.equal(res.blocked, true, `expected ${c.name} to be blocked`);
    }
  });
});

test('blocks when an external data root symlink/junction points into an empty folder inside install dir', () => {
  withTempDir(root => {
    const installDir = path.join(root, 'Flint');
    const targetInsideInstall = path.join(installDir, 'data', 'empty-user');
    const externalLink = path.join(root, 'userprofile-dot-flint');

    fs.mkdirSync(targetInsideInstall, { recursive: true });
    fs.symlinkSync(
      targetInsideInstall,
      externalLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const res = detectUserDataInsideInstallDir(installDir, {
      dataRoots: [externalLink],
    });
    assert.equal(res.blocked, true);
    if (res.blocked) {
      assert.equal(res.reason, 'data-root-inside-install-dir');
      assert.equal(res.sourceRoot, externalLink);
    }
  });
});

test('isPathInsideOrEqual handles sibling prefixes and Windows case-insensitivity safely', () => {
  assert.equal(isPathInsideOrEqual('E:\\FlintData\\user', 'E:\\Flint', 'win32'), false);
  assert.equal(isPathInsideOrEqual('e:\\flint\\data\\user', 'E:\\Flint', 'win32'), true);
  assert.equal(isPathInsideOrEqual('E:\\Flint', 'E:\\Flint', 'win32'), true);
});

test('formatInstallDirGuardBlockDialog renders zh-CN and en-US guidance with detected paths', () => {
  const hit = {
    blocked: true as const,
    reason: 'user-data-marker' as const,
    installDir: 'E:\\Flint',
    matchedPath: 'E:\\Flint\\data\\config\\app.json',
  };
  const zh = formatInstallDirGuardBlockDialog(hit, 'zh-CN');
  assert.match(zh.message, /用户数据/);
  assert.match(zh.detail, /E:\\Flint\\data\\config\\app\.json/);

  const en = formatInstallDirGuardBlockDialog(hit, 'en-US');
  assert.match(en.message, /user data/i);
  assert.match(en.detail, /E:\\Flint\\data\\config\\app\.json/);
});

test('electron-builder.yml wires nsis/installer.nsh and the NSIS guard stays in parity with TS markers', () => {
  const builderYml = fs.readFileSync(path.join(electronRoot, 'electron-builder.yml'), 'utf8');
  assert.match(builderYml, /^\s*include:\s*nsis\/installer\.nsh\s*$/m);

  const nshPath = path.join(electronRoot, 'nsis', 'installer.nsh');
  assert.equal(fs.existsSync(nshPath), true, 'nsis/installer.nsh must exist');
  const nsh = fs.readFileSync(nshPath, 'utf8');

  for (const hook of [
    '!macro customHeader',
    '!macro customPageAfterChangeDir',
    '!macro customInit',
    '!macro customUnInit',
    '!macro customUnInstall',
  ]) {
    assert.ok(nsh.includes(hook), `NSIS guard must define ${hook}`);
  }

  for (const marker of [...USER_DATA_FILE_MARKERS, ...USER_DATA_DIR_MARKERS]) {
    assert.ok(nsh.includes(marker), `NSIS guard must check marker ${marker}`);
  }

  for (const skip of APP_OWNED_SKIP_DIRS) {
    assert.ok(nsh.includes(`"${skip}"`), `NSIS guard must skip app-owned dir ${skip}`);
  }

  // 安全进程检查钩子必须携带尾反斜杠 `\`，避免 `StartsWith('$INSTDIR')` 误停兄弟目录进程。
  const checkHookStart = nsh.indexOf('!macro customCheckAppRunning');
  assert.ok(checkHookStart >= 0, 'NSIS guard must define !macro customCheckAppRunning');
  const checkHook = nsh.slice(checkHookStart, nsh.indexOf('!macro customRemoveFiles'));
  assert.ok(checkHook.includes('FLINT_GUARD_INSTDIR'), 'safe process check must pass trailing-backslash root via env');
  assert.ok(checkHook.includes('StrCpy $flintSafeRoot "$flintSafeRoot\\"'));
  assert.ok(checkHook.includes('OrdinalIgnoreCase'));

  // 普通卸载收口为安全最小改动：不接入递归 un.atomicRMDir，仅探测 $INSTDIR\resources\node\node.exe（含 /SD IDOK）。
  const customRemoveStart = nsh.indexOf('!macro customRemoveFiles');
  assert.ok(customRemoveStart >= 0, 'NSIS guard must define !macro customRemoveFiles');
  const removeSection = nsh.slice(customRemoveStart);
  const splitIdx = removeSection.indexOf('${else}');
  assert.ok(splitIdx > 0, 'customRemoveFiles must separate normal uninstall from upgrade branch');
  const normalUninstallBranch = removeSection.slice(0, splitIdx);
  const upgradeBranch = removeSection.slice(splitIdx);

  assert.equal(normalUninstallBranch.includes('Call un.atomicRMDir'), false, 'normal uninstall must not call recursive un.atomicRMDir');
  assert.ok(normalUninstallBranch.includes('$INSTDIR\\resources\\node\\node.exe'));
  assert.ok(normalUninstallBranch.includes('/SD IDOK'));
  assert.ok(normalUninstallBranch.includes('bundled_node_locked'));
  assert.equal(/taskkill\s+.*node\.exe/i.test(nsh), false, 'NSIS guard must never kill system node.exe');

  // 升级分支保留分阶段移动与回滚，保存 RMDir 错误态，并用 FindFirst/FindNext 跳过 `.`/`..` 判断真实残留。
  assert.ok(upgradeBranch.includes('Call un.atomicRMDir'));
  assert.ok(upgradeBranch.includes('Call un.restoreFiles'));
  assert.ok(upgradeBranch.includes('ClearErrors'));
  assert.ok(upgradeBranch.includes('FindFirst $R4 $R5 "$INSTDIR\\*.*"'));
  assert.ok(upgradeBranch.includes('${If} $R5 != "."'));
  assert.ok(upgradeBranch.includes('${AndIf} $R5 != ".."'));
  assert.ok(upgradeBranch.includes('remove_failed_residual_attempting_restore'));
  assert.equal(upgradeBranch.includes('${If} ${FileExists} "$INSTDIR\\*.*"'), false, 'upgrade branch must not treat empty root dir as residual');
  assert.ok(upgradeBranch.includes('files_removed'));
  assert.ok(upgradeBranch.includes('Abort'));
});
