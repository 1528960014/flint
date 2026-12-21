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
  armInstallerWaiter,
  armPortableReplaceWaiter,
  buildNsisInteractiveFallbackArgs,
  buildNsisSilentUpdateArgs,
  normalizeNsisDirArg,
  resolveWritableMacOsAppBundle,
  resolveWritablePortableExecutable,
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

// Exercise the real PowerShell/FileShare/ProcessStartInfo boundary. The target
// is a temporary receipt writer, never a downloaded package or an installer.
test('Windows waiter runs silent installer after exit, verifies args, relaunches app, falls back on failure, and rejects changed digest',
  { skip: process.platform !== 'win32', timeout: 45_000 }, async t => {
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
      return 7;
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
      });
      console.log(pid);
      process.stdin.resume();
    `;
    const logPath = path.join(root, 'handoff.log');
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
    for (let i = 0; i < 180 && !launched; ++i) {
      launched = await fs.readFile(appExe + '.launched', 'utf8').catch(() => '');
      if (!launched) await delay(50);
    }
    assert.equal(launched.trim(), '--updated');

    // 2) Failure fallback: when silent install exits non-zero, waiter retries interactive installer (--updated /D=...)
    await fs.unlink(installerExe + '.receipt');
    await fs.writeFile(installerExe + '.fail-silent', '1');
    await armInstallerWaiter(installerExe, hash, pid, { installDir, logPath });
    let fallbackReceipt = '';
    for (let i = 0; i < 160; ++i) {
      fallbackReceipt = await fs.readFile(installerExe + '.receipt', 'utf8').catch(() => '');
      const entries = fallbackReceipt.trim().split(/\r?\n/).filter(Boolean);
      if (entries.length >= 2) break;
      await delay(50);
    }
    const fallbackLines = fallbackReceipt.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(fallbackLines.length, 2, `expected silent + fallback invocations, got: ${fallbackReceipt}`);
    assert.match(fallbackLines[0], /^after exit\|\/S --updated --force-run \/D=/);
    assert.match(fallbackLines[1], /^after exit\|--updated \/D=/);

    // 3) Digest mismatch must be refused without launching installer
    await fs.unlink(installerExe + '.receipt');
    await fs.unlink(installerExe + '.fail-silent');
    const refused = await armInstallerWaiter(installerExe, '0'.repeat(64), pid, { logPath });
    const running = () => {
      try {
        process.kill(refused, 0);
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
        return false;
      }
    };
    for (let i = 0; i < 100 && running(); ++i) await delay(50);
    assert.equal(running(), false, 'mismatch decision did not settle');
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
