// One hidden, profile-free PowerShell process. GetProcessById only; no WMI scan or
// process-name matching. Warm it up before the first window, never spawn per sample.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { createInterface } from 'node:readline';

export const roles = ['renderer', 'gpu', 'main', 'daemon'];
export const powershell = () => path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');

const program = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $rows = foreach ($idText in $line.Split(',')) {
      $p = [Diagnostics.Process]::GetProcessById([int]$idText)
      try {
        [pscustomobject]@{
          pid = $p.Id
          creationTicks = $p.StartTime.ToUniversalTime().Ticks.ToString()
          cpuMs = $p.TotalProcessorTime.TotalMilliseconds
          workingSetBytes = $p.WorkingSet64
          privateBytes = $p.PrivateMemorySize64
        }
      } finally { $p.Dispose() }
    }
    [Console]::WriteLine((ConvertTo-Json -InputObject @($rows) -Compress))
  } catch { [Console]::WriteLine((ConvertTo-Json @{error=$_.Exception.Message} -Compress)) }
}
`;

export async function deadline(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export function openSampler() {
  assert.equal(process.platform, 'win32');
  const child = spawn(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', program],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  exit.catch(() => {}); // A failed spawn is reported by snapshot/close.
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', s => { errors = (errors + s).slice(-2000); });
  child.stdin.on('error', () => {}); // stdout EOF / close is authoritative.
  return {
    async snapshot(pids) {
      const owners = roles.flatMap(role => pids[role].map(pid => ({ role, pid })));
      const ids = owners.map(x => x.pid);
      assert.ok(roles.every(k => pids[k].length) && ids.every(n => Number.isSafeInteger(n) && n > 0) &&
        new Set(ids).size === ids.length, 'Missing or shared process ID');
      const fromMs = performance.now();
      child.stdin.write(ids.join(',') + '\n');
      const { value, done } = await deadline(lines.next(), 10_000, 'Windows PID sampler timed out');
      const toMs = performance.now();
      assert.ok(!done, 'Windows PID sampler exited: ' + errors);
      const rows = JSON.parse(value);
      assert.ok(Array.isArray(rows) && rows.length === ids.length, 'Incomplete PID snapshot: ' + value);
      const processes = Object.fromEntries(roles.map(k => [k, []]));
      for (const [i, r] of rows.entries()) {
        assert.equal(r.pid, ids[i]);
        assert.match(r.creationTicks, /^\d+$/);
        assert.ok(Number.isFinite(r.cpuMs) && r.cpuMs >= 0 && r.workingSetBytes > 0 && r.privateBytes > 0, 'Invalid OS counter');
        processes[owners[i].role].push(r);
      }
      return { fromMs, toMs, processes };
    },
    async close() {
      child.stdin.end();
      try {
        const [code] = await deadline(exit, 3000, 'PID sampler did not exit');
        assert.equal(code, 0, 'PID sampler: ' + errors);
      } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
    },
  };
}
