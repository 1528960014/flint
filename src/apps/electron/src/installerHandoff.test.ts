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
import { armInstallerWaiter } from './installerHandoff.ts';

// Exercise the real PowerShell/FileShare/ProcessStartInfo boundary. The target
// is a temporary receipt writer, never a downloaded package or an installer.
test('Windows waiter launches matching fixture only after parent exit and rejects a changed digest',
  { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flint update waiter '));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const file = path.join(root, 'harmless fixture.exe');
    const ps = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const fixture = `$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -OutputAssembly $env:FLINT_TEST_RECEIPT_EXE -OutputType WindowsApplication -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
class Receipt {
  static void Main() {
    string file = Assembly.GetExecutingAssembly().Location;
    bool parentAlive;
    // ShellExecute can use the shell's environment rather than the waiter's.
    // Observe the synthetic parent independently of environment inheritance.
    try { parentAlive = !Process.GetProcessById(int.Parse(File.ReadAllText(file + ".pid"))).HasExited; }
    catch (ArgumentException) { parentAlive = false; }
    File.WriteAllText(file + ".receipt", parentAlive ? "premature" : "after exit");
  }
}
'@`;
    await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', fixture],
      { windowsHide: true, env: { ...process.env, FLINT_TEST_RECEIPT_EXE: file } });
    const hash = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    // This is the process that owns the launcher, not just a PID passed by
    // a still-living test runner. Its real exit must leave the waiter alive.
    const driver = `
      const { armInstallerWaiter } = await import(process.argv[1]);
      const pid = await armInstallerWaiter(process.argv[2],process.argv[3],process.pid);
      console.log(pid);
      process.stdin.resume();
    `;
    const parent = spawn(process.execPath, ['--input-type=module','-e',driver,
      new URL('./installerHandoff.ts',import.meta.url).href,file,hash], { windowsHide:true, stdio:['pipe','pipe','inherit'] });
    const exited = once(parent,'exit');
    t.after(() => { if (parent.exitCode === null && !parent.killed) parent.kill(); });
    const pid = parent.pid!;
    await fs.writeFile(file+'.pid', String(pid));
    const lines = createInterface({ input: parent.stdout! });
    const armed = await lines[Symbol.asyncIterator]().next();
    assert.match(armed.value ?? '', /^[1-9]\d*$/);
    await assert.rejects(fs.access(file+'.receipt'), {code:'ENOENT'});
    parent.stdin!.end();
    assert.equal((await exited)[0],0);
    let receipt = '';
    for (let i=0; i<100 && !receipt; ++i) {
      receipt = await fs.readFile(file+'.receipt', 'utf8').catch(() => '');
      if (!receipt) await delay(50);
    }
    assert.equal(receipt, 'after exit');
    await fs.unlink(file+'.receipt');
    const refused = await armInstallerWaiter(file,'0'.repeat(64),pid);
    const running = () => { try { process.kill(refused,0); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      return false;
    } };
    for (let i=0; i<100 && running(); ++i) await delay(50);
    assert.equal(running(),false,'mismatch decision did not settle');
    await assert.rejects(fs.access(file+'.receipt'), {code:'ENOENT'});
  });
