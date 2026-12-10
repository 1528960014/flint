import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const verifyAfterExit = `
$ErrorActionPreference = 'Stop'
try { $parent = [Diagnostics.Process]::GetProcessById([int]$env:FLINT_QUITTING_PID) }
catch [ArgumentException] { $parent = $null }
if ($parent -and -not $parent.WaitForExit(300000)) { exit 1 }
$file = [IO.File]::Open($env:FLINT_INSTALLER, 'Open', 'Read', 'Read')
try {
  $sha = [Security.Cryptography.SHA256]::Create()
  $digest = ([BitConverter]::ToString($sha.ComputeHash($file))).Replace('-','')
  if ($digest -ne $env:FLINT_INSTALLER_SHA256) { exit 1 }
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $env:FLINT_INSTALLER
  $info.UseShellExecute = $true
  [void][Diagnostics.Process]::Start($info)
} finally { $file.Dispose() }`;

// Windows PowerShell can exit 0 without executing its script when launched
// with DETACHED_PROCESS. Conversely, a direct non-detached libuv child can die
// with Electron. Start a normal hidden platform waiter from a short-lived
// launcher and require its PID receipt before permitting the host to exit.
// Only the constant program goes on the command line, never the package path.
const armWaiter = `
$ErrorActionPreference = 'Stop'
$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = (Join-Path $PSHOME 'powershell.exe')
$info.Arguments = '-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(verifyAfterExit, 'utf16le').toString('base64')}'
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $true
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
$waiter = [Diagnostics.Process]::Start($info)
[Console]::WriteLine($waiter.Id)`;

export async function armInstallerWaiter(installer: string, sha256: string, quittingPid: number): Promise<number> {
  const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(exe, ['-NoProfile', '-NonInteractive', '-Command', armWaiter], {
    windowsHide: true, timeout: 15_000,
    env: { ...process.env, FLINT_QUITTING_PID: String(quittingPid), FLINT_INSTALLER: installer, FLINT_INSTALLER_SHA256: sha256 },
  });
  if (!/^[1-9]\d*$/.test(stdout.trim())) throw new Error('Installer waiter did not acknowledge startup');
  return Number(stdout.trim());
}

export async function handOffInstaller(installer: string, sha256: string): Promise<void> {
  await armInstallerWaiter(installer, sha256, process.pid);
}
