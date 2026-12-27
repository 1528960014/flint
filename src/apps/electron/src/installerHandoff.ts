import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/** Flint NSIS 用户数据保护 Guard 专属退出码，避免与 NSIS 原生 uninstallFailed (2) 冲突。 */
export const FLINT_GUARD_EXIT_CODE = 101;
/** 检测到安装目录在超时后仍有残留进程占锁时的 Waiter 退出码。 */
export const FLINT_INSTALL_DIR_LOCKED_EXIT_CODE = 3;

export interface WindowsInstallerHandoffOptions {
  /** Installation directory to pass via NSIS `/D=<dir>` and monitor for process exit. */
  installDir?: string | null;
  /** Packaged application executable path to verify relaunch / fallback-launch after silent install. */
  appExePath?: string | null;
  /** Run NSIS silently with `--updated --force-run` (default: true). */
  silent?: boolean;
  /** Optional log file path for post-exit update diagnostics. */
  logPath?: string | null;
  /** Optional NSIS internal diagnostic log path written by `installer.nsh`. */
  nsisLogPath?: string | null;
  /** Optional guard abort marker file written by `installer.nsh`. */
  guardFlagPath?: string | null;
  /** Optional Windows named mutex name to serialize concurrent update waiters. */
  mutexName?: string | null;
  /** Show lightweight native Windows progress window during silent install (default: true outside tests). */
  showProgressWindow?: boolean;
  /** UI locale for native progress/error dialogs (e.g. `zh-CN`, `en-US`). */
  locale?: string | null;
  /** Seconds to wait for processes inside `installDir` to exit before aborting (default: 15). */
  processWaitTimeoutSec?: number;
  /** Seconds to wait for NSIS `--force-run` relaunch before fallback launch (default: 10). */
  relaunchCheckTimeoutSec?: number;
  /** Milliseconds to wait for detached waiter startup receipt (default: 10000). */
  armTimeoutMs?: number;
}

export interface PortableReplaceHandoffOptions {
  /** Optional log file path for post-exit update diagnostics. */
  logPath?: string | null;
  /** Optional Windows named mutex name to serialize concurrent portable updates. */
  mutexName?: string | null;
  /** Milliseconds to wait for detached waiter startup receipt (default: 10000). */
  armTimeoutMs?: number;
}

export interface MacOsAppReplaceHandoffOptions {
  /** Optional log file path for post-exit update diagnostics. */
  logPath?: string | null;
}

export function normalizeNsisDirArg(installDir?: string | null): string | null {
  if (!installDir) return null;
  const trimmed = installDir.trim().replace(/[\\/]+$/, '');
  if (!trimmed || trimmed.length <= 2) return null;
  // NSIS /D= cannot contain quotes or control characters.
  if (/["\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

export function buildNsisSilentUpdateArgs(installDir?: string | null): string {
  const normalized = normalizeNsisDirArg(installDir);
  return normalized
    ? `/S --updated --force-run /D=${normalized}`
    : '/S --updated --force-run';
}

export function buildNsisInteractiveFallbackArgs(installDir?: string | null): string {
  const normalized = normalizeNsisDirArg(installDir);
  return normalized ? `--updated /D=${normalized}` : '--updated';
}

/** 基于安装/目标路径生成稳定的 Windows 命名互斥锁名，防止同一安装目录并发跑多个更新器。 */
export function buildWindowsUpdateMutexName(targetPath?: string | null): string {
  const normalized = targetPath?.trim().replace(/[\\/]+$/, '').toLowerCase();
  if (!normalized) {
    return 'Local\\FlintUpdateHandoff-default';
  }
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return `Local\\FlintUpdateHandoff-${digest}`;
}

function defaultIsWritableDirSync(dirPath: string): boolean {
  try {
    fsSync.accessSync(dirPath, fsSync.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultIsFileSync(filePath: string): boolean {
  try {
    return fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultIsDirSync(dirPath: string): boolean {
  try {
    return fsSync.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function resolveWritablePortableExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  checks: {
    isFileSync?: (p: string) => boolean;
    isWritableDirSync?: (p: string) => boolean;
  } = {},
): string | null {
  if (platform !== 'win32') return null;
  const raw = env.PORTABLE_EXECUTABLE_FILE?.trim();
  if (!raw || !path.win32.isAbsolute(raw) || !/\.exe$/i.test(raw)) return null;
  const resolved = path.win32.resolve(raw);
  const isFile = checks.isFileSync ?? defaultIsFileSync;
  const isWritable = checks.isWritableDirSync ?? defaultIsWritableDirSync;
  if (!isFile(resolved)) return null;
  const parentDir = path.win32.dirname(resolved);
  if (!parentDir || parentDir === resolved || !isWritable(parentDir)) return null;
  return resolved;
}

export function resolveWritableMacOsAppBundle(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  checks: {
    isDirSync?: (p: string) => boolean;
    isWritableDirSync?: (p: string) => boolean;
  } = {},
): string | null {
  if (platform !== 'darwin') return null;
  const trimmed = execPath.trim();
  if (!trimmed || !path.posix.isAbsolute(trimmed)) return null;
  const normalized = path.posix.resolve(trimmed);
  const marker = '.app/Contents/MacOS/';
  const idx = normalized.indexOf(marker);
  if (idx <= 0) return null;
  const appBundlePath = normalized.slice(0, idx + 4);
  if (
    appBundlePath.startsWith('/Volumes/') ||
    appBundlePath.includes('/AppTranslocation/')
  ) {
    return null;
  }
  const parentDir = path.posix.dirname(appBundlePath);
  if (!parentDir || parentDir === appBundlePath) return null;
  const isDir = checks.isDirSync ?? defaultIsDirSync;
  const isWritable = checks.isWritableDirSync ?? defaultIsWritableDirSync;
  if (!isDir(appBundlePath) || !isWritable(parentDir) || !isWritable(appBundlePath)) {
    return null;
  }
  return appBundlePath;
}

export function defaultUpdateLogPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || os.tmpdir();
    return path.win32.join(localAppData, 'Flint', 'logs', 'update-handoff.log');
  }
  return path.posix.join(os.tmpdir(), 'flint-update-handoff.log');
}

export function defaultNsisUpdateLogPath(): string {
  const localAppData = process.env.LOCALAPPDATA?.trim() || os.tmpdir();
  return path.win32.join(localAppData, 'Flint', 'logs', 'nsis-update.log');
}

export function defaultGuardFlagPath(): string {
  const localAppData = process.env.LOCALAPPDATA?.trim() || os.tmpdir();
  return path.win32.join(localAppData, 'Flint', 'logs', 'nsis-guard-abort.flag');
}

function isAutomatedTestEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV === 'test' ||
    env.NODE_TEST_CONTEXT !== undefined ||
    env.CI === 'true' ||
    env.FLINT_ELECTRON_QA_HEADLESS === '1'
  );
}

function resolveWindowsPowerShellExe(): string {
  return path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/** 取消已预备但尚未接管退出的 Waiter 进程（例如用户在 before-quit 取消退出）。 */
export function cancelArmedWaiter(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid);
    return true;
  } catch {
    return false;
  }
}

/**
 * Launches a Windows PowerShell waiter from a temporary UTF-8 BOM `.ps1` file
 * via a short-lived launcher using `ProcessStartInfo` (`UseShellExecute = true`,
 * `WindowStyle = Hidden`) and confirms startup via a PID receipt file written
 * by the waiter script itself.
 *
 * Why this specific combination:
 * 1) Avoids `DETACHED_PROCESS` (`spawn(..., { detached: true, stdio: 'ignore' })`),
 *    under which Windows PowerShell 5.1 can silently exit 0 without executing its script;
 * 2) Avoids `UseShellExecute = false` redirected-handle inheritance, which can stall
 *    the short-lived launcher until the waiter finishes;
 * 3) Avoids the 32KB `-EncodedCommand` limit by executing the UTF-8 BOM `.ps1` file.
 */
const launchWindowsWaiterScript = `
$ErrorActionPreference = 'Stop'
$scriptPath = $env:FLINT_WAITER_SCRIPT
if (-not $scriptPath -or -not (Test-Path -LiteralPath $scriptPath)) {
  throw 'Missing update waiter script path'
}
$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = (Join-Path $PSHOME 'powershell.exe')
$info.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '"'
$info.WorkingDirectory = (Split-Path -Parent $scriptPath)
$info.UseShellExecute = $true
$info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
$waiter = [Diagnostics.Process]::Start($info)
if (-not $waiter) {
  throw 'Failed to start update waiter process'
}
[Console]::WriteLine($waiter.Id)
`;

async function spawnDetachedWindowsPowerShellWaiter(
  prefix: string,
  scriptContent: string,
  envVars: Record<string, string>,
  timeoutMs: number = 10_000,
): Promise<number> {
  const exe = resolveWindowsPowerShellExe();
  const id = randomUUID().replace(/-/g, '');
  const tmpDir = os.tmpdir();
  const scriptPath = path.join(tmpDir, `${prefix}-${id}.ps1`);
  const receiptPath = path.join(tmpDir, `${prefix}-${id}.pid`);

  // Windows PowerShell 5.1 需要 UTF-8 BOM 才能正确解析脚本内的中文字符串。
  await fs.writeFile(scriptPath, `\uFEFF${scriptContent}`, 'utf8');

  let launchedPid: number | null = null;
  const effectiveTimeoutMs = Math.max(1_000, timeoutMs);
  const deadline = Date.now() + effectiveTimeoutMs;

  try {
    const { stdout } = await promisify(execFile)(
      exe,
      ['-NoProfile', '-NonInteractive', '-Command', launchWindowsWaiterScript],
      {
        windowsHide: true,
        timeout: effectiveTimeoutMs,
        env: {
          ...process.env,
          ...envVars,
          FLINT_WAITER_SCRIPT: scriptPath,
          FLINT_WAITER_RECEIPT: receiptPath,
        },
      },
    );
    const trimmed = stdout.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      launchedPid = Number(trimmed);
    }

    while (Date.now() < deadline) {
      try {
        const raw = (await fs.readFile(receiptPath, 'utf8')).trim();
        if (/^[1-9]\d*$/.test(raw)) {
          await fs.unlink(receiptPath).catch(() => {});
          return Number(raw);
        }
      } catch {
        // 回执文件尚未写入，继续短暂轮询。
      }
      if (launchedPid !== null) {
        let alive = true;
        try {
          process.kill(launchedPid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
            alive = false;
          }
        }
        if (!alive) {
          // 进程已退出但可能刚落盘回执，再补读一次。
          const raw = (await fs.readFile(receiptPath, 'utf8').catch(() => '')).trim();
          if (/^[1-9]\d*$/.test(raw)) {
            await fs.unlink(receiptPath).catch(() => {});
            return Number(raw);
          }
          throw new Error(
            `Update waiter exited before acknowledging startup (pid=${launchedPid})`,
          );
        }
      }
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`Update waiter did not acknowledge startup within ${timeoutMs}ms`);
  } catch (error) {
    if (launchedPid !== null) {
      cancelArmedWaiter(launchedPid);
    }
    await fs.unlink(receiptPath).catch(() => {});
    await fs.unlink(scriptPath).catch(() => {});
    throw error;
  }
}

export const verifyAndRunNsisAfterExit = `
$ErrorActionPreference = 'Stop'
$scriptSelfPath = $MyInvocation.MyCommand.Path
$receiptPath = $env:FLINT_WAITER_RECEIPT
if ($receiptPath) {
  try { [IO.File]::WriteAllText($receiptPath, "$PID") } catch {}
}

$logFile = $env:FLINT_UPDATE_LOG
$nsisLogFile = $env:FLINT_NSIS_LOG
$guardFlagFile = $env:FLINT_GUARD_FLAG
$guardExitCode = 101
if ($env:FLINT_GUARD_EXIT_CODE -and ($env:FLINT_GUARD_EXIT_CODE -as [int])) {
  $guardExitCode = [int]$env:FLINT_GUARD_EXIT_CODE
}
$showUi = ($env:FLINT_SHOW_PROGRESS -eq '1')
$isZh = ($env:FLINT_UPDATE_LOCALE -and $env:FLINT_UPDATE_LOCALE.ToLowerInvariant().StartsWith('zh'))

function Write-UpdateLog([string]$msg) {
  if (-not $logFile) { return }
  try {
    $dir = Split-Path -Parent $logFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
    if (Test-Path -LiteralPath $logFile) {
      $len = (Get-Item -LiteralPath $logFile -ErrorAction SilentlyContinue).Length
      if ($len -and $len -gt 2097152) {
        $oldLog = "$logFile.old"
        if (Test-Path -LiteralPath $oldLog) { Remove-Item -LiteralPath $oldLog -Force -ErrorAction SilentlyContinue }
        Move-Item -LiteralPath $logFile -Destination $oldLog -Force -ErrorAction SilentlyContinue
      }
    }
    $line = ("[{0}][waiter={1}] {2}" -f ([DateTime]::UtcNow.ToString('o')), $PID, $msg)
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  } catch {}
}

function Append-NsisLogTailToUpdateLog {
  if (-not $nsisLogFile -or -not (Test-Path -LiteralPath $nsisLogFile)) { return }
  try {
    $tail = @(Get-Content -LiteralPath $nsisLogFile -Tail 12 -ErrorAction SilentlyContinue)
    if ($tail.Count -gt 0) {
      Write-UpdateLog ("NSIS log tail ($nsisLogFile): " + ($tail -join ' | '))
    }
  } catch {}
}

function Show-UpdateMessageBox([string]$title, [string]$body, [string]$iconName = 'Warning') {
  if (-not $showUi) { return }
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
    $icon = [System.Windows.Forms.MessageBoxIcon]::Warning
    if ($iconName -eq 'Error') { $icon = [System.Windows.Forms.MessageBoxIcon]::Error }
    elseif ($iconName -eq 'Information') { $icon = [System.Windows.Forms.MessageBoxIcon]::Information }
    [void][System.Windows.Forms.MessageBox]::Show(
      $body,
      $title,
      [System.Windows.Forms.MessageBoxButtons]::OK,
      $icon,
      [System.Windows.Forms.MessageBoxDefaultButton]::Button1,
      [System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly
    )
  } catch {}
}

$progressState = [System.Collections.Hashtable]::Synchronized(@{
  Title = if ($isZh) { 'Flint 更新' } else { 'Flint Update' }
  Headline = if ($isZh) { '正在安装 Flint 更新，预计约 1 分钟，请勿手动重启' } else { 'Installing Flint update (~1 min). Please do not relaunch manually.' }
  Status = if ($isZh) { '正在准备更新环境...' } else { 'Preparing update...' }
  ShouldClose = $false
})
$progressRunspace = $null
$progressPs = $null
$progressAsync = $null

function Start-ProgressWindow {
  if (-not $showUi) { return }
  try {
    $rs = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
    $rs.ApartmentState = 'STA'
    $rs.ThreadOptions = 'ReuseThread'
    $rs.Open()
    $rs.SessionStateProxy.SetVariable('uiState', $progressState)
    $ps = [PowerShell]::Create()
    $ps.Runspace = $rs
    [void]$ps.AddScript({
      try {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        [System.Windows.Forms.Application]::EnableVisualStyles()

        $form = New-Object System.Windows.Forms.Form
        $form.Text = [string]$uiState.Title
        $form.Size = New-Object System.Drawing.Size(440, 152)
        $form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
        $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
        $form.MaximizeBox = $false
        $form.MinimizeBox = $false
        $form.ControlBox = $false
        $form.TopMost = $false
        $form.ShowInTaskbar = $true
        $form.BackColor = [System.Drawing.Color]::FromArgb(250, 250, 252)

        $headline = New-Object System.Windows.Forms.Label
        $headline.Text = [string]$uiState.Headline
        $headline.Location = New-Object System.Drawing.Point(22, 20)
        $headline.Size = New-Object System.Drawing.Size(392, 26)
        $headline.Font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)
        $headline.ForeColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
        $form.Controls.Add($headline)

        $statusLabel = New-Object System.Windows.Forms.Label
        $statusLabel.Text = [string]$uiState.Status
        $statusLabel.Location = New-Object System.Drawing.Point(22, 50)
        $statusLabel.Size = New-Object System.Drawing.Size(392, 22)
        $statusLabel.Font = New-Object System.Drawing.Font('Segoe UI', 9)
        $statusLabel.ForeColor = [System.Drawing.Color]::FromArgb(82, 82, 91)
        $form.Controls.Add($statusLabel)

        $bar = New-Object System.Windows.Forms.ProgressBar
        $bar.Location = New-Object System.Drawing.Point(22, 84)
        $bar.Size = New-Object System.Drawing.Size(392, 14)
        $bar.Style = [System.Windows.Forms.ProgressBarStyle]::Marquee
        $bar.MarqueeAnimationSpeed = 28
        $form.Controls.Add($bar)

        $timer = New-Object System.Windows.Forms.Timer
        $timer.Interval = 150
        $timer.Add_Tick({
          $statusLabel.Text = [string]$uiState.Status
          if ($uiState.ShouldClose) {
            $timer.Stop()
            $form.Close()
          }
        })
        $form.Add_Shown({ $timer.Start() })
        $form.Add_FormClosed({ $timer.Dispose() })
        [void]$form.ShowDialog()
        $form.Dispose()
      } catch {}
    })
    $script:progressRunspace = $rs
    $script:progressPs = $ps
    $script:progressAsync = $ps.BeginInvoke()
  } catch {
    Write-UpdateLog ("Native progress window unavailable: " + $_.Exception.Message)
  }
}

function Set-ProgressStatus([string]$text) {
  $progressState.Status = $text
}

function Close-ProgressWindow {
  $progressState.ShouldClose = $true
  if ($script:progressPs -and $script:progressAsync) {
    try {
      [void]$script:progressAsync.AsyncWaitHandle.WaitOne(2000)
      $script:progressPs.EndInvoke($script:progressAsync)
    } catch {}
  }
  if ($script:progressPs) {
    try { $script:progressPs.Dispose() } catch {}
    $script:progressPs = $null
  }
  if ($script:progressRunspace) {
    try { $script:progressRunspace.Close(); $script:progressRunspace.Dispose() } catch {}
    $script:progressRunspace = $null
  }
  $script:progressAsync = $null
}

# Matches strictly by ExecutablePath prefix under $installDir so bundled
# resources/node/node.exe locks are caught without touching system node.exe.
function Get-InstallDirProcesses([string]$dirPrefix) {
  $found = @()
  try {
    $procs = Get-CimInstance -ClassName Win32_Process -ErrorAction Stop
    foreach ($p in $procs) {
      if ($p.ProcessId -eq $PID) { continue }
      $exe = $p.ExecutablePath
      if ($exe -and $exe.StartsWith($dirPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $found += [PSCustomObject]@{ Id = [int]$p.ProcessId; Name = [string]$p.Name; Path = [string]$exe }
      }
    }
    return $found
  } catch {
    foreach ($p in (Get-Process -ErrorAction SilentlyContinue)) {
      if ($p.Id -eq $PID) { continue }
      try {
        $exe = $p.Path
        if ($exe -and $exe.StartsWith($dirPrefix, [StringComparison]::OrdinalIgnoreCase)) {
          $found += [PSCustomObject]@{ Id = [int]$p.Id; Name = [string]$p.ProcessName; Path = [string]$exe }
        }
      } catch {}
    }
    return $found
  }
}

function Start-AppExe([string]$exePath) {
  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath)) { return $false }
  try {
    $ri = New-Object Diagnostics.ProcessStartInfo
    $ri.FileName = $exePath
    $ri.Arguments = '--updated'
    $ri.WorkingDirectory = (Split-Path -Parent $exePath)
    $ri.UseShellExecute = $true
    [void][Diagnostics.Process]::Start($ri)
    Write-UpdateLog "Relaunched $exePath --updated"
    return $true
  } catch {
    Write-UpdateLog ("Failed to relaunch app: " + $_.Exception.Message)
    return $false
  }
}

function Start-VerifiedInstaller([string]$installerPath, [string]$expectedSha, [string]$argsText) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $file = [IO.File]::Open($installerPath, 'Open', 'Read', 'Read')
  try {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $digest = ([BitConverter]::ToString($sha.ComputeHash($file))).Replace('-','')
    } finally { $sha.Dispose() }
    $sw.Stop()
    if (-not $digest.Equals($expectedSha, [StringComparison]::OrdinalIgnoreCase)) {
      Write-UpdateLog "SHA-256 mismatch after $($sw.ElapsedMilliseconds)ms (expected $expectedSha, got $digest)"
      return $null
    }
    Write-UpdateLog "Verified installer SHA-256 in $($sw.ElapsedMilliseconds)ms"
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $installerPath
    if ($argsText) { $info.Arguments = $argsText }
    $info.UseShellExecute = $true
    return [Diagnostics.Process]::Start($info)
  } finally { $file.Dispose() }
}

function Complete-AppliedStagedUpdate([string]$installerPath, [string]$expectedSha, [string]$targetDir) {
  if (-not $installerPath) { return }
  try {
    $stageDir = Split-Path -Parent $installerPath
    if (-not $stageDir) { return }
    if ((Split-Path -Leaf $stageDir) -ne 'staged') { return }
    $manifestPath = Join-Path $stageDir 'staged-update.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) { return }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $manifestSha = [string]$manifest.binarySha256
    if (-not $manifestSha -or -not $manifestSha.Equals($expectedSha, [StringComparison]::OrdinalIgnoreCase)) { return }
    $updatesRoot = Split-Path -Parent $stageDir
    $releaseTag = [string]$manifest.releaseTag
    if ($updatesRoot -and $releaseTag) {
      $receipt = [ordered]@{
        releaseTag = $releaseTag
        binarySha256 = $manifestSha
        installDir = if ($targetDir) { $targetDir } else { '' }
        appliedAtUtc = [DateTime]::UtcNow.ToString('o')
      }
      $receiptPath = Join-Path $updatesRoot 'applied-update.json'
      [IO.File]::WriteAllText($receiptPath, ($receipt | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
      Write-UpdateLog "Recorded applied update receipt for $releaseTag at $receiptPath"
    }
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-UpdateLog "Cleaned applied staged update directory $stageDir"
  } catch {
    Write-UpdateLog ("Failed to finalize staged update cleanup: " + $_.Exception.Message)
  }
}

function Invoke-FlintNsisWaiter {
  $mutex = $null
  $mutexAcquired = $false

  try {
    $mutexName = $env:FLINT_UPDATE_MUTEX
    if (-not $mutexName) { $mutexName = 'Local\\FlintUpdateHandoff-default' }
    $quittingPid = [int]$env:FLINT_QUITTING_PID
    $installDir = $env:FLINT_INSTALL_DIR
    $appExe = $env:FLINT_APP_EXE
    $installer = $env:FLINT_INSTALLER
    $expectedSha = $env:FLINT_INSTALLER_SHA256
    $argsText = $env:FLINT_INSTALLER_ARGS
    $fallbackArgs = $env:FLINT_INSTALLER_FALLBACK_ARGS
    $processWaitTimeoutSec = 15
    if ($env:FLINT_PROCESS_WAIT_TIMEOUT_SEC -and ($env:FLINT_PROCESS_WAIT_TIMEOUT_SEC -as [int])) {
      $processWaitTimeoutSec = [Math]::Max(1, [int]$env:FLINT_PROCESS_WAIT_TIMEOUT_SEC)
    }
    $relaunchTimeoutSec = 10
    if ($env:FLINT_RELAUNCH_TIMEOUT_SEC -and ($env:FLINT_RELAUNCH_TIMEOUT_SEC -as [int])) {
      $relaunchTimeoutSec = [Math]::Max(1, [int]$env:FLINT_RELAUNCH_TIMEOUT_SEC)
    }

    Write-UpdateLog "Waiter started for quitting PID $quittingPid (installDir='$installDir', mutex='$mutexName')"

    $mutex = New-Object System.Threading.Mutex($false, $mutexName)
    try {
      $mutexAcquired = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
      $mutexAcquired = $true
      Write-UpdateLog "Recovered abandoned update mutex '$mutexName'"
    }
    if (-not $mutexAcquired) {
      Write-UpdateLog "Another update waiter already holds mutex '$mutexName'; exiting without launching duplicate installer"
      return 0
    }

    $waitParentSw = [Diagnostics.Stopwatch]::StartNew()
    try { $parent = [Diagnostics.Process]::GetProcessById($quittingPid) }
    catch [ArgumentException] { $parent = $null }
    if ($parent -and -not $parent.WaitForExit(300000)) {
      $waitParentSw.Stop()
      Write-UpdateLog "Timed out waiting for parent PID $quittingPid after $($waitParentSw.ElapsedMilliseconds)ms"
      return 1
    }
    $waitParentSw.Stop()
    Write-UpdateLog "Quitting PID $quittingPid exited (waited $($waitParentSw.ElapsedMilliseconds)ms)"

    Start-ProgressWindow
    Set-ProgressStatus $(if ($isZh) { '正在等待旧进程释放安装目录...' } else { 'Waiting for processes in install directory to exit...' })

    if ($installDir) {
      $prefix = $installDir.TrimEnd('\\') + '\\'
      $scanSw = [Diagnostics.Stopwatch]::StartNew()
      $deadline = [DateTime]::UtcNow.AddSeconds($processWaitTimeoutSec)
      $alive = @()
      while ($true) {
        $alive = @(Get-InstallDirProcesses $prefix)
        if ($alive.Count -eq 0) { break }
        if ([DateTime]::UtcNow -ge $deadline) { break }
        Start-Sleep -Milliseconds 250
      }
      $scanSw.Stop()
      Write-UpdateLog "Install directory process check settled in $($scanSw.ElapsedMilliseconds)ms (remaining=$($alive.Count))"
      if ($alive.Count -gt 0) {
        $details = @($alive | ForEach-Object { "PID=$($_.Id) Name=$($_.Name) Path=$($_.Path)" })
        Write-UpdateLog ("Install directory still locked; aborting before launching NSIS: " + ($details -join '; '))
        Close-ProgressWindow
        $procNames = (($alive | ForEach-Object { "$($_.Name) (PID $($_.Id))" }) -join ', ')
        $msgTitle = if ($isZh) { 'Flint 更新已中止' } else { 'Flint Update Aborted' }
        $msgBody = if ($isZh) {
          "安装目录仍被以下进程占用，已取消本次更新以避免卸载失败：\`r\`n$procNames\`r\`n\`r\`n请关闭上述进程后重试更新。日志：$logFile"
        } else {
          "Update was aborted because processes are still locking the install directory:\`r\`n$procNames\`r\`n\`r\`nClose these processes and retry. Log: $logFile"
        }
        Show-UpdateMessageBox $msgTitle $msgBody 'Warning'
        [void](Start-AppExe $appExe)
        return 3
      }
    }

    if ($guardFlagFile -and (Test-Path -LiteralPath $guardFlagFile)) {
      Remove-Item -LiteralPath $guardFlagFile -Force -ErrorAction SilentlyContinue
    }

    Set-ProgressStatus $(if ($isZh) { '正在校验安装包完整性...' } else { 'Verifying update package integrity...' })
    $installStartUtc = [DateTime]::UtcNow
    $proc = $null
    try {
      $proc = Start-VerifiedInstaller $installer $expectedSha $argsText
    } catch {
      Write-UpdateLog ("Failed to start installer: " + $_.Exception.Message)
      Close-ProgressWindow
      [void](Start-AppExe $appExe)
      return 1
    }
    if (-not $proc) {
      Close-ProgressWindow
      [void](Start-AppExe $appExe)
      return 1
    }
    Write-UpdateLog "Started installer PID $($proc.Id) with args: $argsText"
    Set-ProgressStatus $(if ($isZh) { '正在静默安装更新（请勿关闭或手动重开）...' } else { 'Installing update silently (please wait)...' })

    $installSw = [Diagnostics.Stopwatch]::StartNew()
    # Wait for the installer to complete (up to 10 minutes) so we can verify relaunch or fall back cleanly.
    if (-not $proc.WaitForExit(600000)) {
      $installSw.Stop()
      Write-UpdateLog "Installer PID $($proc.Id) did not finish within timeout ($($installSw.ElapsedMilliseconds)ms)"
      Close-ProgressWindow
      return 1
    }
    $installSw.Stop()
    $exitCode = $proc.ExitCode
    Write-UpdateLog "Installer PID $($proc.Id) exited with code $exitCode after $($installSw.ElapsedMilliseconds)ms"

    # If UAC elevation spawned an inner NSIS instance, wait for it to finish before checking relaunch.
    $installerProcName = [IO.Path]::GetFileNameWithoutExtension($installer)
    if ($installerProcName) {
      $innerDeadline = [DateTime]::UtcNow.AddSeconds(120)
      while ([DateTime]::UtcNow -lt $innerDeadline) {
        $others = @(Get-Process -Name $installerProcName -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $proc.Id })
        if ($others.Count -eq 0) { break }
        Start-Sleep -Milliseconds 400
      }
    }

    if ($exitCode -eq 0) {
      Complete-AppliedStagedUpdate $installer $expectedSha $installDir
      Set-ProgressStatus $(if ($isZh) { '更新完成，正在启动新版 Flint...' } else { 'Update complete, launching Flint...' })
      if ($appExe -and (Test-Path -LiteralPath $appExe)) {
        $appProcName = [IO.Path]::GetFileNameWithoutExtension($appExe)
        $restarted = $false
        $relaunchSw = [Diagnostics.Stopwatch]::StartNew()
        $checkDeadline = [DateTime]::UtcNow.AddSeconds($relaunchTimeoutSec)
        $minStartUtc = $installStartUtc.AddSeconds(-2)
        while ([DateTime]::UtcNow -lt $checkDeadline) {
          $running = @(Get-Process -Name $appProcName -ErrorAction SilentlyContinue | Where-Object {
            try {
              if ($_.Id -eq $quittingPid) { return $false }
              if (-not $_.Path -or -not $_.Path.Equals($appExe, [StringComparison]::OrdinalIgnoreCase)) { return $false }
              try {
                return ($_.StartTime.ToUniversalTime() -ge $minStartUtc)
              } catch {
                return $true
              }
            } catch { $false }
          })
          if ($running.Count -gt 0) {
            $restarted = $true
            $relaunchSw.Stop()
            Write-UpdateLog "Detected relaunched app PID $($running[0].Id) in $($relaunchSw.ElapsedMilliseconds)ms"
            break
          }
          Start-Sleep -Milliseconds 250
        }
        if (-not $restarted) {
          $relaunchSw.Stop()
          Write-UpdateLog "App not yet running after \${relaunchTimeoutSec}s ($($relaunchSw.ElapsedMilliseconds)ms); performing fallback relaunch"
          [void](Start-AppExe $appExe)
        }
      }
      Close-ProgressWindow
      return 0
    }

    $guardTriggered = ($exitCode -eq $guardExitCode) -or ($guardFlagFile -and (Test-Path -LiteralPath $guardFlagFile))
    if ($guardTriggered) {
      $flagDetail = ''
      if ($guardFlagFile -and (Test-Path -LiteralPath $guardFlagFile)) {
        try {
          $flagDetail = ((Get-Content -LiteralPath $guardFlagFile -ErrorAction SilentlyContinue) -join ' | ')
          Remove-Item -LiteralPath $guardFlagFile -Force -ErrorAction SilentlyContinue
        } catch {}
      }
      Write-UpdateLog "Installer aborted by Flint user-data protection guard (exitCode=$exitCode, detail='$flagDetail'); relaunching existing app"
      Close-ProgressWindow
      [void](Start-AppExe $appExe)
      return $guardExitCode
    }

    Append-NsisLogTailToUpdateLog
    Close-ProgressWindow

    if ($fallbackArgs) {
      Write-UpdateLog "Silent install failed with exit code $exitCode; falling back to interactive installer"
      try {
        $fallbackProc = Start-VerifiedInstaller $installer $expectedSha $fallbackArgs
        if ($fallbackProc) {
          Write-UpdateLog "Started interactive fallback installer PID $($fallbackProc.Id)"
          return 0
        }
      } catch {
        Write-UpdateLog ("Fallback interactive installer failed: " + $_.Exception.Message)
      }
    }

    $errTitle = if ($isZh) { 'Flint 更新失败' } else { 'Flint Update Failed' }
    $errBody = if ($isZh) {
      "静默安装失败（错误码 $exitCode）。详细日志请查看：\`r\`n$logFile"
    } else {
      "Silent update failed (exit code $exitCode). Check logs at:\`r\`n$logFile"
    }
    Show-UpdateMessageBox $errTitle $errBody 'Error'
    [void](Start-AppExe $appExe)
    return $exitCode
  } finally {
    Close-ProgressWindow
    if ($mutex) {
      if ($mutexAcquired) {
        try { $mutex.ReleaseMutex() } catch {}
      }
      try { $mutex.Dispose() } catch {}
    }
    if ($receiptPath -and (Test-Path -LiteralPath $receiptPath)) {
      Remove-Item -LiteralPath $receiptPath -Force -ErrorAction SilentlyContinue
    }
    if ($scriptSelfPath -and (Test-Path -LiteralPath $scriptSelfPath)) {
      Remove-Item -LiteralPath $scriptSelfPath -Force -ErrorAction SilentlyContinue
    }
  }
}

$finalExitCode = @(Invoke-FlintNsisWaiter)[-1]
exit ([int]$finalExitCode)`;

const verifyAndReplacePortableAfterExit = `
$ErrorActionPreference = 'Stop'
$scriptSelfPath = $MyInvocation.MyCommand.Path
$receiptPath = $env:FLINT_WAITER_RECEIPT
if ($receiptPath) {
  try { [IO.File]::WriteAllText($receiptPath, "$PID") } catch {}
}

$logFile = $env:FLINT_UPDATE_LOG
function Write-UpdateLog([string]$msg) {
  if (-not $logFile) { return }
  try {
    $dir = Split-Path -Parent $logFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
    $line = ("[{0}][waiter={1}] {2}" -f ([DateTime]::UtcNow.ToString('o')), $PID, $msg)
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  } catch {}
}

function Start-PortableExe([string]$exePath) {
  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath)) { return }
  $ri = New-Object Diagnostics.ProcessStartInfo
  $ri.FileName = $exePath
  $ri.Arguments = '--updated'
  $ri.WorkingDirectory = (Split-Path -Parent $exePath)
  $ri.UseShellExecute = $true
  [void][Diagnostics.Process]::Start($ri)
}

function Complete-AppliedPortableStagedUpdate([string]$stagedPath, [string]$expectedSha, [string]$targetExe) {
  if (-not $stagedPath) { return }
  try {
    $stageDir = Split-Path -Parent $stagedPath
    if (-not $stageDir -or (Split-Path -Leaf $stageDir) -ne 'staged') { return }
    $manifestPath = Join-Path $stageDir 'staged-update.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) { return }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $manifestSha = [string]$manifest.binarySha256
    if (-not $manifestSha -or -not $manifestSha.Equals($expectedSha, [StringComparison]::OrdinalIgnoreCase)) { return }
    $updatesRoot = Split-Path -Parent $stageDir
    $releaseTag = [string]$manifest.releaseTag
    if ($updatesRoot -and $releaseTag) {
      $receipt = [ordered]@{
        releaseTag = $releaseTag
        binarySha256 = $manifestSha
        installDir = if ($targetExe) { (Split-Path -Parent $targetExe) } else { '' }
        appliedAtUtc = [DateTime]::UtcNow.ToString('o')
      }
      $receiptPath = Join-Path $updatesRoot 'applied-update.json'
      [IO.File]::WriteAllText($receiptPath, ($receipt | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
    }
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-UpdateLog "Cleaned applied portable staged update directory $stageDir"
  } catch {}
}

function Invoke-FlintPortableWaiter {
  $mutex = $null
  $mutexAcquired = $false

  try {
    $mutexName = $env:FLINT_UPDATE_MUTEX
    if (-not $mutexName) { $mutexName = 'Local\\FlintUpdateHandoff-portable' }
    $mutex = New-Object System.Threading.Mutex($false, $mutexName)
    try {
      $mutexAcquired = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
      $mutexAcquired = $true
    }
    if (-not $mutexAcquired) {
      Write-UpdateLog "Another portable update waiter already holds mutex '$mutexName'; exiting"
      return 0
    }

    Write-UpdateLog "Portable waiter started for quitting PID $env:FLINT_QUITTING_PID"
    try { $parent = [Diagnostics.Process]::GetProcessById([int]$env:FLINT_QUITTING_PID) }
    catch [ArgumentException] { $parent = $null }
    if ($parent -and -not $parent.WaitForExit(300000)) {
      return 1
    }

    $target = $env:FLINT_PORTABLE_TARGET
    if (-not $target) {
      return 1
    }

    # Wait for the outer electron-builder portable wrapper process to release the executable handle.
    $unlockDeadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $unlockDeadline) {
      if (-not (Test-Path -LiteralPath $target)) { break }
      try {
        $probe = [IO.File]::Open($target, 'Open', 'ReadWrite', 'None')
        $probe.Dispose()
        break
      } catch {
        Start-Sleep -Milliseconds 250
      }
    }

    $tmpNew = "$target.flint-update-new"
    $backup = "$target.flint-update-bak"
    $file = [IO.File]::Open($env:FLINT_INSTALLER, 'Open', 'Read', 'Read')
    try {
      $sha = [Security.Cryptography.SHA256]::Create()
      try {
        $digest = ([BitConverter]::ToString($sha.ComputeHash($file))).Replace('-','')
      } finally { $sha.Dispose() }
      if (-not $digest.Equals($env:FLINT_INSTALLER_SHA256, [StringComparison]::OrdinalIgnoreCase)) {
        Write-UpdateLog "Portable SHA-256 mismatch"
        return 1
      }
      $file.Position = 0
      $out = [IO.File]::Open($tmpNew, 'Create', 'Write', 'None')
      try {
        $file.CopyTo($out)
        $out.Flush()
      } finally { $out.Dispose() }
    } finally { $file.Dispose() }

    try {
      if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $target) { [IO.File]::Move($target, $backup) }
      [IO.File]::Move($tmpNew, $target)
      if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
      Complete-AppliedPortableStagedUpdate $env:FLINT_INSTALLER $env:FLINT_INSTALLER_SHA256 $target
      Write-UpdateLog "Portable executable replaced cleanly; relaunching $target"
      Start-PortableExe $target
      return 0
    } catch {
      Write-UpdateLog ("Portable replace failed: " + $_.Exception.Message)
      if (Test-Path -LiteralPath $tmpNew) { Remove-Item -LiteralPath $tmpNew -Force -ErrorAction SilentlyContinue }
      if (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
        try { [IO.File]::Move($backup, $target) } catch {}
      }
      try { Start-PortableExe $target } catch {}
      return 1
    }
  } finally {
    if ($mutex) {
      if ($mutexAcquired) {
        try { $mutex.ReleaseMutex() } catch {}
      }
      try { $mutex.Dispose() } catch {}
    }
    if ($receiptPath -and (Test-Path -LiteralPath $receiptPath)) {
      Remove-Item -LiteralPath $receiptPath -Force -ErrorAction SilentlyContinue
    }
    if ($scriptSelfPath -and (Test-Path -LiteralPath $scriptSelfPath)) {
      Remove-Item -LiteralPath $scriptSelfPath -Force -ErrorAction SilentlyContinue
    }
  }
}

$finalPortableExitCode = @(Invoke-FlintPortableWaiter)[-1]
exit ([int]$finalPortableExitCode)`;

const verifyAndReplaceMacOsAppAfterExit = `
set -eu
log() {
  if [ -n "\${FLINT_UPDATE_LOG:-}" ]; then
    printf '[%s] %s\\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$1" >> "$FLINT_UPDATE_LOG" 2>/dev/null || true
  fi
}

QUITTING_PID="$FLINT_QUITTING_PID"
PKG="$FLINT_UPDATE_PACKAGE"
EXPECTED_SHA="$(printf '%s' "$FLINT_UPDATE_SHA256" | tr '[:upper:]' '[:lower:]')"
TARGET_APP="$FLINT_MACOS_TARGET_APP"
KIND="$FLINT_UPDATE_KIND"

log "macOS waiter started for quitting PID $QUITTING_PID"
i=0
while kill -0 "$QUITTING_PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 1500 ]; then
    log "Timed out waiting for quitting PID $QUITTING_PID"
    exit 1
  fi
  sleep 0.2
done

ACTUAL_SHA="$(/usr/bin/shasum -a 256 "$PKG" | awk '{print tolower($1)}')"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  log "SHA-256 mismatch (expected $EXPECTED_SHA, got $ACTUAL_SHA)"
  exit 1
fi

PARENT_DIR="$(dirname "$TARGET_APP")"
TMP_DIR="$(mktemp -d "$PARENT_DIR/.flint-update-XXXXXX")"
MNT_DIR=""
BACKUP_APP="$PARENT_DIR/.Flint.app.flint-update-bak.$$"

cleanup() {
  if [ -n "$MNT_DIR" ]; then
    /usr/bin/hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR" >/dev/null 2>&1 || true
}
trap cleanup EXIT

mkdir -p "$TMP_DIR/extract"
if [ "$KIND" = "archive" ]; then
  /usr/bin/ditto -xk "$PKG" "$TMP_DIR/extract"
elif [ "$KIND" = "dmg" ]; then
  MNT_DIR="$TMP_DIR/mnt"
  mkdir -p "$MNT_DIR"
  /usr/bin/hdiutil attach -nobrowse -readonly -mountpoint "$MNT_DIR" "$PKG" >/dev/null
  SRC_APP=""
  if [ -d "$MNT_DIR/Flint.app" ]; then
    SRC_APP="$MNT_DIR/Flint.app"
  else
    SRC_APP="$(find "$MNT_DIR" -maxdepth 2 -name '*.app' -type d | head -n 1 || true)"
  fi
  if [ -z "$SRC_APP" ] || [ ! -d "$SRC_APP" ]; then
    log "No .app bundle found inside DMG"
    /usr/bin/open -n "$TARGET_APP" >/dev/null 2>&1 || true
    exit 1
  fi
  /usr/bin/ditto "$SRC_APP" "$TMP_DIR/extract/$(basename "$SRC_APP")"
  /usr/bin/hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true
  MNT_DIR=""
else
  log "Unsupported macOS update artifact kind: $KIND"
  exit 1
fi

NEW_APP=""
if [ -d "$TMP_DIR/extract/Flint.app" ]; then
  NEW_APP="$TMP_DIR/extract/Flint.app"
else
  NEW_APP="$(find "$TMP_DIR/extract" -maxdepth 2 -name '*.app' -type d | head -n 1 || true)"
fi
if [ -z "$NEW_APP" ] || [ ! -x "$NEW_APP/Contents/MacOS/Flint" ]; then
  log "Extracted .app bundle is missing executable Contents/MacOS/Flint"
  /usr/bin/open -n "$TARGET_APP" >/dev/null 2>&1 || true
  exit 1
fi

rm -rf "$BACKUP_APP" >/dev/null 2>&1 || true
if ! mv "$TARGET_APP" "$BACKUP_APP"; then
  log "Failed moving existing app to backup; relaunching existing app"
  /usr/bin/open -n "$TARGET_APP" >/dev/null 2>&1 || true
  exit 1
fi
if ! mv "$NEW_APP" "$TARGET_APP"; then
  log "Failed moving new app into place; rolling back"
  mv "$BACKUP_APP" "$TARGET_APP" >/dev/null 2>&1 || true
  /usr/bin/open -n "$TARGET_APP" >/dev/null 2>&1 || true
  exit 1
fi

rm -rf "$BACKUP_APP" >/dev/null 2>&1 || true
/usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" >/dev/null 2>&1 || true
STAGE_DIR="$(dirname "$PKG")"
if [ "$(basename "$STAGE_DIR")" = "staged" ] && [ -f "$STAGE_DIR/staged-update.json" ]; then
  if grep -i -q "$EXPECTED_SHA" "$STAGE_DIR/staged-update.json" 2>/dev/null; then
    UPDATES_ROOT="$(dirname "$STAGE_DIR")"
    REL_TAG="$(sed -n 's/.*"releaseTag"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$STAGE_DIR/staged-update.json" | head -n 1 || true)"
    if [ -n "$REL_TAG" ]; then
      printf '{"releaseTag":"%s","binarySha256":"%s","installDir":"%s","appliedAtUtc":"%s"}\\n' \\
        "$REL_TAG" "$EXPECTED_SHA" "$TARGET_APP" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" \\
        > "$UPDATES_ROOT/applied-update.json" 2>/dev/null || true
    fi
    rm -rf "$STAGE_DIR" >/dev/null 2>&1 || true
    log "Cleaned applied staged update directory $STAGE_DIR"
  fi
fi
log "Replaced $TARGET_APP cleanly; relaunching"
/usr/bin/open -n "$TARGET_APP" --args --updated >/dev/null 2>&1 || true
exit 0`;

export async function armInstallerWaiter(
  installer: string,
  sha256: string,
  quittingPid: number,
  options: WindowsInstallerHandoffOptions = {},
): Promise<number> {
  const silent = options.silent !== false;
  const installDir = normalizeNsisDirArg(options.installDir);
  const appExe = options.appExePath?.trim() || '';
  const installerArgs = silent ? buildNsisSilentUpdateArgs(installDir) : '';
  const fallbackArgs = silent ? buildNsisInteractiveFallbackArgs(installDir) : '';
  const logPath =
    options.logPath === undefined ? defaultUpdateLogPath('win32') : (options.logPath ?? '');
  const nsisLogPath =
    options.nsisLogPath === undefined ? defaultNsisUpdateLogPath() : (options.nsisLogPath ?? '');
  const guardFlagPath =
    options.guardFlagPath === undefined ? defaultGuardFlagPath() : (options.guardFlagPath ?? '');
  const mutexName =
    options.mutexName?.trim() || buildWindowsUpdateMutexName(installDir ?? installer);
  const showProgressWindow =
    options.showProgressWindow !== undefined
      ? options.showProgressWindow
      : !isAutomatedTestEnvironment();
  const locale = options.locale?.trim() || 'zh-CN';
  const processWaitTimeoutSec =
    typeof options.processWaitTimeoutSec === 'number' && Number.isFinite(options.processWaitTimeoutSec)
      ? Math.max(1, Math.round(options.processWaitTimeoutSec))
      : 15;
  const relaunchCheckTimeoutSec =
    typeof options.relaunchCheckTimeoutSec === 'number' && Number.isFinite(options.relaunchCheckTimeoutSec)
      ? Math.max(1, Math.round(options.relaunchCheckTimeoutSec))
      : 10;

  return spawnDetachedWindowsPowerShellWaiter(
    'flint-nsis-waiter',
    verifyAndRunNsisAfterExit,
    {
      FLINT_QUITTING_PID: String(quittingPid),
      FLINT_INSTALLER: installer,
      FLINT_INSTALLER_SHA256: sha256,
      FLINT_INSTALL_DIR: installDir ?? '',
      FLINT_APP_EXE: appExe,
      FLINT_INSTALLER_ARGS: installerArgs,
      FLINT_INSTALLER_FALLBACK_ARGS: fallbackArgs,
      FLINT_UPDATE_LOG: logPath,
      FLINT_NSIS_LOG: nsisLogPath,
      FLINT_GUARD_FLAG: guardFlagPath,
      FLINT_GUARD_EXIT_CODE: String(FLINT_GUARD_EXIT_CODE),
      FLINT_UPDATE_MUTEX: mutexName,
      FLINT_SHOW_PROGRESS: showProgressWindow ? '1' : '0',
      FLINT_UPDATE_LOCALE: locale,
      FLINT_PROCESS_WAIT_TIMEOUT_SEC: String(processWaitTimeoutSec),
      FLINT_RELAUNCH_TIMEOUT_SEC: String(relaunchCheckTimeoutSec),
    },
    options.armTimeoutMs ?? 10_000,
  );
}

export async function armPortableReplaceWaiter(
  stagedExe: string,
  sha256: string,
  targetExePath: string,
  quittingPid: number,
  options: PortableReplaceHandoffOptions = {},
): Promise<number> {
  const logPath =
    options.logPath === undefined ? defaultUpdateLogPath('win32') : (options.logPath ?? '');
  const mutexName =
    options.mutexName?.trim() || buildWindowsUpdateMutexName(targetExePath);

  return spawnDetachedWindowsPowerShellWaiter(
    'flint-portable-waiter',
    verifyAndReplacePortableAfterExit,
    {
      FLINT_QUITTING_PID: String(quittingPid),
      FLINT_INSTALLER: stagedExe,
      FLINT_INSTALLER_SHA256: sha256,
      FLINT_PORTABLE_TARGET: targetExePath,
      FLINT_UPDATE_LOG: logPath,
      FLINT_UPDATE_MUTEX: mutexName,
    },
    options.armTimeoutMs ?? 10_000,
  );
}

export async function armMacOsAppReplaceWaiter(
  packagePath: string,
  sha256: string,
  targetAppPath: string,
  artifactKind: 'dmg' | 'archive',
  quittingPid: number,
  options: MacOsAppReplaceHandoffOptions = {},
): Promise<number> {
  const logPath = options.logPath === undefined ? defaultUpdateLogPath('darwin') : (options.logPath ?? '');
  const launcher = `nohup /bin/sh -c "$FLINT_MACOS_WAITER_SCRIPT" </dev/null >/dev/null 2>&1 & printf '%s\\n' "$!"`;
  const { stdout } = await promisify(execFile)(
    '/bin/sh',
    ['-c', launcher],
    {
      timeout: 15_000,
      env: {
        ...process.env,
        FLINT_MACOS_WAITER_SCRIPT: verifyAndReplaceMacOsAppAfterExit,
        FLINT_QUITTING_PID: String(quittingPid),
        FLINT_UPDATE_PACKAGE: packagePath,
        FLINT_UPDATE_SHA256: sha256,
        FLINT_MACOS_TARGET_APP: targetAppPath,
        FLINT_UPDATE_KIND: artifactKind,
        FLINT_UPDATE_LOG: logPath,
      },
    },
  );
  if (!/^[1-9]\d*$/.test(stdout.trim())) {
    throw new Error('macOS update waiter did not acknowledge startup');
  }
  return Number(stdout.trim());
}

export async function handOffInstaller(
  installer: string,
  sha256: string,
  options: WindowsInstallerHandoffOptions = {},
): Promise<number> {
  return armInstallerWaiter(installer, sha256, process.pid, options);
}

export async function handOffPortableReplace(
  stagedExe: string,
  sha256: string,
  targetExePath: string,
  options: PortableReplaceHandoffOptions = {},
): Promise<number> {
  return armPortableReplaceWaiter(stagedExe, sha256, targetExePath, process.pid, options);
}

export async function handOffMacOsAppReplace(
  packagePath: string,
  sha256: string,
  targetAppPath: string,
  artifactKind: 'dmg' | 'archive',
  options: MacOsAppReplaceHandoffOptions = {},
): Promise<number> {
  return armMacOsAppReplaceWaiter(
    packagePath,
    sha256,
    targetAppPath,
    artifactKind,
    process.pid,
    options,
  );
}
