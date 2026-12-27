import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  FLINT_GUARD_EXIT_CODE,
  armInstallerWaiter,
  armPortableReplaceWaiter,
  buildNsisInteractiveFallbackArgs,
  buildNsisSilentUpdateArgs,
  buildWindowsUpdateMutexName,
  normalizeNsisDirArg,
  resolveWritableMacOsAppBundle,
  resolveWritablePortableExecutable,
  verifyAndRunNsisAfterExit,
} from './installerHandoff.ts';

test('NSIS argument builders format silent auto-update and interactive fallback flags cleanly', () => {
  assert.equal(normalizeNsisDirArg('C:\\Users\\demo\\AppData\\Local\\Programs\\Flint\\'), 'C:\\Users\\demo\\AppData\\Local\\Programs\\Flint');
  assert.equal(normalizeNsisDirArg('C:\\'), null);
  assert.equal(normalizeNsisDirArg('C:\\Bad"Quote\\Flint'), null);
  assert.equal(normalizeNsisDirArg(''), null);

  assert.equal(
    buildNsisSilentUpdateArgs('C:\\Program Files\\Flint\\'),
    '/S --updated --force-run /D=C:\\Program Files\\Flint',
  );
  assert.equal(buildNsisSilentUpdateArgs(null), '/S --updated --force-run');
  assert.equal(
    buildNsisInteractiveFallbackArgs('D:\\Apps\\Flint\\'),
    '--updated /D=D:\\Apps\\Flint',
  );
  assert.equal(buildNsisInteractiveFallbackArgs(undefined), '--updated');

  assert.equal(FLINT_GUARD_EXIT_CODE, 101);
  assert.equal(
    buildWindowsUpdateMutexName('C:\\Program Files\\Flint\\'),
    buildWindowsUpdateMutexName('c:\\program files\\flint'),
  );
  assert.notEqual(
    buildWindowsUpdateMutexName('C:\\Program Files\\Flint'),
    buildWindowsUpdateMutexName('D:\\Apps\\Flint'),
  );
  assert.equal(buildWindowsUpdateMutexName(null), 'Local\\FlintUpdateHandoff-default');
});

test('platform target resolvers guard writable portable and macOS app bundle paths', () => {
  const portablePath = 'D:\\Portable\\Flint-portable.exe';
  assert.equal(
    resolveWritablePortableExecutable(
      { PORTABLE_EXECUTABLE_FILE: portablePath },
      'win32',
      { isFileSync: p => p === portablePath, isWritableDirSync: p => p === 'D:\\Portable' },
    ),
    portablePath,
  );
  assert.equal(
    resolveWritablePortableExecutable(
      { PORTABLE_EXECUTABLE_FILE: portablePath },
      'win32',
      { isFileSync: () => true, isWritableDirSync: () => false },
    ),
    null,
  );
  assert.equal(
    resolveWritablePortableExecutable(
      { PORTABLE_EXECUTABLE_FILE: portablePath },
      'darwin',
      { isFileSync: () => true, isWritableDirSync: () => true },
    ),
    null,
  );

  assert.equal(
    resolveWritableMacOsAppBundle(
      '/Applications/Flint.app/Contents/MacOS/Flint',
      'darwin',
      { isDirSync: p => p === '/Applications/Flint.app', isWritableDirSync: () => true },
    ),
    '/Applications/Flint.app',
  );
  assert.equal(
    resolveWritableMacOsAppBundle(
      '/Volumes/Flint 1.2.0/Flint.app/Contents/MacOS/Flint',
      'darwin',
      { isDirSync: () => true, isWritableDirSync: () => true },
    ),
    null,
  );
  assert.equal(
    resolveWritableMacOsAppBundle(
      '/private/var/folders/xx/AppTranslocation/ABC/d/Flint.app/Contents/MacOS/Flint',
      'darwin',
      { isDirSync: () => true, isWritableDirSync: () => true },
    ),
    null,
  );
  assert.equal(
    resolveWritableMacOsAppBundle(
      '/Applications/Flint.app/Contents/MacOS/Flint',
      'darwin',
      { isDirSync: () => true, isWritableDirSync: p => p !== '/Applications' },
    ),
    null,
  );
});

test('Windows NSIS waiter PowerShell script keeps bundled-node comment intact without accidental JS escapes', () => {
  assert.doesNotMatch(verifyAndRunNsisAfterExit, /\r|\n[^\n#]*\bode\.exe\b/i);
  assert.match(
    verifyAndRunNsisAfterExit,
    /^# Matches strictly by ExecutablePath prefix under \$installDir so bundled\n# resources\/node\/node\.exe locks are caught without touching system node\.exe\.$/m,
  );
  // 确认模板里没有被 JS 误解释出来的控制字符或单反斜杠 \r / \n 导致的半截路径
  assert.equal(verifyAndRunNsisAfterExit.includes('\r'), false);
  assert.equal(verifyAndRunNsisAfterExit.includes('esources'), true);
});

// Exercise the real PowerShell/FileShare/ProcessStartInfo boundary. The target
// is a temporary receipt writer, never a downloaded package or an installer.
test('Windows waiter runs silent installer after exit, verifies args, relaunches app, falls back on failure, and rejects changed digest',
  { skip: process.platform !== 'win32', timeout: 90_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flint update waiter '));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const installDir = path.join(root, 'Install Dir');
    await fs.mkdir(installDir, { recursive: true });
    const installerExe = path.join(root, 'harmless fixture.exe');
    const appExe = path.join(installDir, 'FlintFixture.exe');
    const ps = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

    const compileScript = `$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -OutputAssembly $env:FLINT_TEST_INSTALLER_EXE -OutputType WindowsApplication -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
class InstallerFixture {
  static int Main(string[] args) {
    string file = Assembly.GetExecutingAssembly().Location;
    bool parentAlive;
    try { parentAlive = !Process.GetProcessById(int.Parse(File.ReadAllText(file + ".pid"))).HasExited; }
    catch (ArgumentException) { parentAlive = false; }
    string mode = parentAlive ? "premature" : "after exit";
    string line = mode + "|" + string.Join(" ", args) + Environment.NewLine;
    File.AppendAllText(file + ".receipt", line);
    if (File.Exists(file + ".fail-silent") && Array.IndexOf(args, "/S") >= 0) {
      int code = 7;
      int.TryParse(File.ReadAllText(file + ".fail-silent").Trim(), out code);
      return code == 0 ? 7 : code;
    }
    if (File.Exists(file + ".hold-ms")) {
      int holdMs = 0;
      if (int.TryParse(File.ReadAllText(file + ".hold-ms").Trim(), out holdMs) && holdMs > 0) {
        System.Threading.Thread.Sleep(holdMs);
      }
    }
    return 0;
  }
}
'@
Add-Type -Language CSharp -OutputAssembly $env:FLINT_TEST_APP_EXE -OutputType WindowsApplication -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
class AppFixture {
  static void Main(string[] args) {
    string file = Assembly.GetExecutingAssembly().Location;
    File.WriteAllText(file + ".launched", string.Join(" ", args));
  }
}
'@`;
    await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', compileScript], {
      windowsHide: true,
      env: { ...process.env, FLINT_TEST_INSTALLER_EXE: installerExe, FLINT_TEST_APP_EXE: appExe },
    });
    const hash = createHash('sha256').update(await fs.readFile(installerExe)).digest('hex');

    // 1) Happy path: silent install after parent exit + automatic fallback relaunch of appExe with --updated
    const driver = `
      const { armInstallerWaiter } = await import(process.argv[1]);
      const pid = await armInstallerWaiter(process.argv[2], process.argv[3], process.pid, {
        installDir: process.argv[4],
        appExePath: process.argv[5],
        logPath: process.argv[6],
        relaunchCheckTimeoutSec: 2,
      });
      console.log(pid);
      process.stdin.resume();
    `;
    const logPath = path.join(root, 'handoff.log');
    const nsisLogPath = path.join(root, 'nsis-update.log');
    const guardFlagPath = path.join(root, 'nsis-guard-abort.flag');
    const armStartedAt = Date.now();
    const parent = spawn(
      process.execPath,
      [
        '--input-type=module', '-e', driver,
        new URL('./installerHandoff.ts', import.meta.url).href,
        installerExe, hash, installDir, appExe, logPath,
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const exited = once(parent, 'exit');
    t.after(() => { if (parent.exitCode === null && !parent.killed) parent.kill(); });
    const pid = parent.pid!;
    await fs.writeFile(installerExe + '.pid', String(pid));
    const lines = createInterface({ input: parent.stdout! });
    const armed = await lines[Symbol.asyncIterator]().next();
    assert.match(armed.value ?? '', /^[1-9]\d*$/);
    // 确认断 stdio + 临时 .ps1 彻底消除 15s 死锁（应在 8s 内返回回执）。
    assert.ok(Date.now() - armStartedAt < 8_000, 'armInstallerWaiter must not stall on stdio pipe');
    await assert.rejects(fs.access(installerExe + '.receipt'), { code: 'ENOENT' });
    parent.stdin!.end();
    assert.equal((await exited)[0], 0);

    let receipt = '';
    for (let i = 0; i < 120 && !receipt; ++i) {
      receipt = await fs.readFile(installerExe + '.receipt', 'utf8').catch(() => '');
      if (!receipt) await delay(50);
    }
    assert.match(receipt.trim(), /^after exit\|\/S --updated --force-run \/D=/);
    assert.ok(receipt.includes(installDir), `expected installDir in args: ${receipt}`);

    let launched = '';
    for (let i = 0; i < 240 && !launched; ++i) {
      launched = await fs.readFile(appExe + '.launched', 'utf8').catch(() => '');
      if (!launched) await delay(50);
    }
    assert.equal(launched.trim(), '--updated');

    // 2) Exit code 2 (NSIS uninstallFailed) must NOT be misclassified as guard abort:
    //    it must log NSIS log tail and fall back to interactive installer (--updated /D=...).
    await fs.unlink(installerExe + '.receipt');
    await fs.writeFile(nsisLogPath, 'uninstaller: file_busy path=C:\\Fake\\flashgrep.exe\r\n');
    await fs.writeFile(installerExe + '.fail-silent', '2');
    await armInstallerWaiter(installerExe, hash, pid, {
      installDir,
      logPath,
      nsisLogPath,
      guardFlagPath,
      relaunchCheckTimeoutSec: 2,
    });
    let fallbackReceipt = '';
    for (let i = 0; i < 160; ++i) {
      fallbackReceipt = await fs.readFile(installerExe + '.receipt', 'utf8').catch(() => '');
      const entries = fallbackReceipt.trim().split(/\r?\n/).filter(Boolean);
      if (entries.length >= 2) break;
      await delay(50);
    }
    const fallbackLines = fallbackReceipt.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(fallbackLines.length, 2, `expected silent + fallback invocations on exit 2, got: ${fallbackReceipt}`);
    assert.match(fallbackLines[0], /^after exit\|\/S --updated --force-run \/D=/);
    assert.match(fallbackLines[1], /^after exit\|--updated \/D=/);
    const logAfterExit2 = await fs.readFile(logPath, 'utf8');
    assert.ok(logAfterExit2.includes('file_busy path=C:\\Fake\\flashgrep.exe'), 'NSIS log tail should be captured');

    // 3) Dedicated guard exit code 101 aborts cleanly without interactive fallback and relaunches existing app.
    await fs.unlink(installerExe + '.receipt');
    await fs.unlink(appExe + '.launched').catch(() => {});
    await fs.writeFile(installerExe + '.fail-silent', String(FLINT_GUARD_EXIT_CODE));
    const guardWaiterPid = await armInstallerWaiter(installerExe, hash, pid, {
      installDir,
      appExePath: appExe,
      logPath,
      nsisLogPath,
      guardFlagPath,
      relaunchCheckTimeoutSec: 2,
    });
    const isAlive = (targetPid: number) => {
      try {
        process.kill(targetPid, 0);
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
        return false;
      }
    };
    for (let i = 0; i < 160 && isAlive(guardWaiterPid); ++i) await delay(50);
    const guardReceiptLines = (await fs.readFile(installerExe + '.receipt', 'utf8')).trim().split(/\r?\n/).filter(Boolean);
    assert.equal(guardReceiptLines.length, 1, 'guard abort must not fall back to interactive installer');
    const relaunchedAfterGuard = await fs.readFile(appExe + '.launched', 'utf8');
    assert.equal(relaunchedAfterGuard.trim(), '--updated');

    // 4) Named mutex prevents overlapping waiters from launching duplicate installers.
    await fs.unlink(installerExe + '.receipt');
    await fs.unlink(installerExe + '.fail-silent');
    await fs.writeFile(installerExe + '.hold-ms', '2500');
    const firstMutexWaiter = await armInstallerWaiter(installerExe, hash, pid, {
      installDir,
      logPath,
      nsisLogPath,
      guardFlagPath,
      relaunchCheckTimeoutSec: 1,
    });
    await delay(400);
    const secondMutexWaiter = await armInstallerWaiter(installerExe, hash, pid, {
      installDir,
      logPath,
      nsisLogPath,
      guardFlagPath,
      relaunchCheckTimeoutSec: 1,
    });
    for (let i = 0; i < 200 && (isAlive(firstMutexWaiter) || isAlive(secondMutexWaiter)); ++i) await delay(50);
    await fs.unlink(installerExe + '.hold-ms').catch(() => {});
    const mutexReceiptLines = (await fs.readFile(installerExe + '.receipt', 'utf8')).trim().split(/\r?\n/).filter(Boolean);
    assert.equal(mutexReceiptLines.length, 1, 'second concurrent waiter must exit via mutex without spawning installer');
    const mutexLog = await fs.readFile(logPath, 'utf8');
    assert.ok(mutexLog.includes('already holds mutex'), 'mutex contention should be logged');

    // 5) Non-Flint process inside installDir (e.g. flashgrep) blocks NSIS launch and logs offender.
    await fs.unlink(installerExe + '.receipt');
    const lockerExe = path.join(installDir, 'flashgrep-locker.exe');
    const compileLocker = `$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -OutputAssembly $env:FLINT_TEST_LOCKER_EXE -OutputType WindowsApplication -TypeDefinition @'
class Locker { static void Main() { System.Threading.Thread.Sleep(60000); } }
'@`;
    await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', compileLocker], {
      windowsHide: true,
      env: { ...process.env, FLINT_TEST_LOCKER_EXE: lockerExe },
    });
    const lockerProc = spawn(lockerExe, [], { windowsHide: true, stdio: 'ignore' });
    t.after(() => { if (lockerProc.exitCode === null && !lockerProc.killed) lockerProc.kill(); });
    await delay(200);
    const lockedWaiter = await armInstallerWaiter(installerExe, hash, pid, {
      installDir,
      logPath,
      nsisLogPath,
      guardFlagPath,
      processWaitTimeoutSec: 1,
      relaunchCheckTimeoutSec: 1,
    });
    for (let i = 0; i < 160 && isAlive(lockedWaiter); ++i) await delay(50);
    lockerProc.kill();
    await assert.rejects(fs.access(installerExe + '.receipt'), { code: 'ENOENT' });
    const lockLog = await fs.readFile(logPath, 'utf8');
    assert.ok(lockLog.includes('Install directory still locked') && lockLog.includes('flashgrep-locker'), 'offending process should be logged');

    // 6) Digest mismatch must be refused without launching installer
    const refused = await armInstallerWaiter(installerExe, '0'.repeat(64), pid, { logPath, nsisLogPath, guardFlagPath });
    for (let i = 0; i < 100 && isAlive(refused); ++i) await delay(50);
    assert.equal(isAlive(refused), false, 'mismatch decision did not settle');
    await assert.rejects(fs.access(installerExe + '.receipt'), { code: 'ENOENT' });
  });

test('Windows portable waiter atomically replaces target executable and relaunches updated binary',
  { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flint portable waiter '));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const targetExe = path.join(root, 'Flint-portable.exe');
    const stagedExe = path.join(root, 'Flint-new-portable.exe');
    const ps = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

    const compileScript = `$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -OutputAssembly $env:FLINT_TEST_NEW_EXE -OutputType WindowsApplication -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
class NewPortable {
  static void Main(string[] args) {
    string file = Assembly.GetExecutingAssembly().Location;
    File.WriteAllText(file + ".receipt", "new|" + string.Join(" ", args));
  }
}
'@`;
    await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', compileScript], {
      windowsHide: true,
      env: { ...process.env, FLINT_TEST_NEW_EXE: stagedExe },
    });
    await fs.writeFile(targetExe, 'old-placeholder-binary');
    const hash = createHash('sha256').update(await fs.readFile(stagedExe)).digest('hex');

    const driver = `
      const { armPortableReplaceWaiter } = await import(process.argv[1]);
      const pid = await armPortableReplaceWaiter(process.argv[2], process.argv[3], process.argv[4], process.pid, {
        logPath: process.argv[5],
      });
      console.log(pid);
      process.stdin.resume();
    `;
    const parent = spawn(
      process.execPath,
      [
        '--input-type=module', '-e', driver,
        new URL('./installerHandoff.ts', import.meta.url).href,
        stagedExe, hash, targetExe, path.join(root, 'portable.log'),
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const exited = once(parent, 'exit');
    t.after(() => { if (parent.exitCode === null && !parent.killed) parent.kill(); });
    const lines = createInterface({ input: parent.stdout! });
    const armed = await lines[Symbol.asyncIterator]().next();
    assert.match(armed.value ?? '', /^[1-9]\d*$/);
    parent.stdin!.end();
    assert.equal((await exited)[0], 0);

    let receipt = '';
    for (let i = 0; i < 160 && !receipt; ++i) {
      receipt = await fs.readFile(targetExe + '.receipt', 'utf8').catch(() => '');
      if (!receipt) await delay(50);
    }
    assert.equal(receipt.trim(), 'new|--updated');
    const replacedHash = createHash('sha256').update(await fs.readFile(targetExe)).digest('hex');
    assert.equal(replacedHash, hash);
  });

test('Windows waiter cleans staged directory and records applied-update.json only after exit 0',
  { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flint staged cleanup '));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const installDir = path.join(root, 'InstallDir');
    const updatesDir = path.join(root, 'updates');
    const stageDir = path.join(updatesDir, 'staged');
    await fs.mkdir(installDir, { recursive: true });
    await fs.mkdir(stageDir, { recursive: true });

    const installerExe = path.join(stageDir, 'Flint-Electron-win-x64-20261228-1-setup.exe');
    const ps = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const compileScript = `$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -OutputAssembly $env:FLINT_TEST_STAGE_EXE -OutputType WindowsApplication -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
class StageFixture {
  static int Main() {
    string file = Assembly.GetExecutingAssembly().Location;
    if (File.Exists(file + ".guard-abort")) { return 101; }
    return 0;
  }
}
'@`;
    await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', compileScript], {
      windowsHide: true,
      env: { ...process.env, FLINT_TEST_STAGE_EXE: installerExe },
    });
    const hash = createHash('sha256').update(await fs.readFile(installerExe)).digest('hex');
    const manifest = {
      releaseTag: 'v1.3.5-preview.20261228-1',
      binarySha256: hash,
      assetName: path.basename(installerExe),
      assetPath: installerExe,
      checksumVerified: true,
    };
    await fs.writeFile(path.join(stageDir, 'staged-update.json'), JSON.stringify(manifest), 'utf8');

    const logPath = path.join(root, 'handoff.log');
    const isAlive = (p: number) => {
      try { process.kill(p, 0); return true; }
      catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
    };

    // 1) Guard abort (101) must preserve staged directory and never write applied-update.json
    await fs.writeFile(installerExe + '.guard-abort', '1');
    const abortedPid = await armInstallerWaiter(installerExe, hash, 9999999, {
      installDir,
      logPath,
      relaunchCheckTimeoutSec: 1,
    });
    for (let i = 0; i < 160 && isAlive(abortedPid); ++i) await delay(50);
    await fs.access(path.join(stageDir, 'staged-update.json'));
    await assert.rejects(fs.access(path.join(updatesDir, 'applied-update.json')), { code: 'ENOENT' });

    // 2) Exit 0 must clean updates/staged and write updates/applied-update.json
    await fs.unlink(installerExe + '.guard-abort');
    const okPid = await armInstallerWaiter(installerExe, hash, 9999999, {
      installDir,
      logPath,
      relaunchCheckTimeoutSec: 1,
    });
    for (let i = 0; i < 160 && isAlive(okPid); ++i) await delay(50);
    await assert.rejects(fs.access(stageDir), { code: 'ENOENT' });
    const receiptRaw = await fs.readFile(path.join(updatesDir, 'applied-update.json'), 'utf8');
    const receipt = JSON.parse(receiptRaw) as { releaseTag: string; binarySha256: string; installDir: string };
    assert.equal(receipt.releaseTag, 'v1.3.5-preview.20261228-1');
    assert.equal(receipt.binarySha256, hash);
    assert.equal(receipt.installDir, installDir);
  });
