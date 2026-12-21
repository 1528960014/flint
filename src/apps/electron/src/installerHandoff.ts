import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export interface WindowsInstallerHandoffOptions {
  /** Installation directory to pass via NSIS `/D=<dir>` and monitor for process exit. */
  installDir?: string | null;
  /** Packaged application executable path to verify relaunch / fallback-launch after silent install. */
  appExePath?: string | null;
  /** Run NSIS silently with `--updated --force-run` (default: true). */
  silent?: boolean;
  /** Optional log file path for post-exit update diagnostics. */
  logPath?: string | null;
}

export interface PortableReplaceHandoffOptions {
  /** Optional log file path for post-exit update diagnostics. */
  logPath?: string | null;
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

function defaultUpdateLogPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || os.tmpdir();
    return path.win32.join(localAppData, 'Flint', 'logs', 'update-handoff.log');
  }
  return path.posix.join(os.tmpdir(), 'flint-update-handoff.log');
}

const verifyAndRunNsisAfterExit = `
$ErrorActionPreference = 'Stop'
$logFile = $env:FLINT_UPDATE_LOG
function Write-UpdateLog([string]$msg) {
  if (-not $logFile) { return }
  try {
    $dir = Split-Path -Parent $logFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
    $line = ("[{0}] {1}" -f ([DateTime]::UtcNow.ToString('o')), $msg)
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  } catch {}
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
  $file = [IO.File]::Open($installerPath, 'Open', 'Read', 'Read')
  try {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $digest = ([BitConverter]::ToString($sha.ComputeHash($file))).Replace('-','')
    } finally { $sha.Dispose() }
    if ($digest -ne $expectedSha) {
      Write-UpdateLog "SHA-256 mismatch (expected $expectedSha, got $digest)"
      return $null
    }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $installerPath
    if ($argsText) { $info.Arguments = $argsText }
    $info.UseShellExecute = $true
    return [Diagnostics.Process]::Start($info)
  } finally { $file.Dispose() }
}

Write-UpdateLog "Waiter started for quitting PID $env:FLINT_QUITTING_PID"
try { $parent = [Diagnostics.Process]::GetProcessById([int]$env:FLINT_QUITTING_PID) }
catch [ArgumentException] { $parent = $null }
if ($parent -and -not $parent.WaitForExit(300000)) {
  Write-UpdateLog "Timed out waiting for parent PID to exit"
  exit 1
}

$installDir = $env:FLINT_INSTALL_DIR
$appExe = $env:FLINT_APP_EXE
if ($installDir) {
  $prefix = $installDir.TrimEnd('\\') + '\\'
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while ([DateTime]::UtcNow -lt $deadline) {
    $alive = @(Get-Process -Name 'Flint','flint-daemon' -ErrorAction SilentlyContinue | Where-Object {
      try { $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
    })
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
  }
  Write-UpdateLog "Install directory process check settled"
}

$installer = $env:FLINT_INSTALLER
$expectedSha = $env:FLINT_INSTALLER_SHA256
$argsText = $env:FLINT_INSTALLER_ARGS
$fallbackArgs = $env:FLINT_INSTALLER_FALLBACK_ARGS
$quittingPid = [int]$env:FLINT_QUITTING_PID

$proc = $null
try {
  $proc = Start-VerifiedInstaller $installer $expectedSha $argsText
} catch {
  Write-UpdateLog ("Failed to start installer: " + $_.Exception.Message)
  [void](Start-AppExe $appExe)
  exit 1
}
if (-not $proc) {
  [void](Start-AppExe $appExe)
  exit 1
}
Write-UpdateLog "Started installer PID $($proc.Id) with args: $argsText"

# Wait for the installer to complete (up to 10 minutes) so we can verify relaunch or fall back cleanly.
if (-not $proc.WaitForExit(600000)) {
  Write-UpdateLog "Installer did not finish within timeout"
  exit 1
}
$exitCode = $proc.ExitCode
Write-UpdateLog "Installer exited with code $exitCode"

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
  if ($appExe -and (Test-Path -LiteralPath $appExe)) {
    $appProcName = [IO.Path]::GetFileNameWithoutExtension($appExe)
    $restarted = $false
    $checkDeadline = [DateTime]::UtcNow.AddSeconds(4)
    while ([DateTime]::UtcNow -lt $checkDeadline) {
      $running = @(Get-Process -Name $appProcName -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Id -ne $quittingPid -and $_.Path -and $_.Path.Equals($appExe, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
      })
      if ($running.Count -gt 0) {
        $restarted = $true
        Write-UpdateLog "Detected relaunched app PID $($running[0].Id)"
        break
      }
      Start-Sleep -Milliseconds 250
    }
    if (-not $restarted) {
      Write-UpdateLog "App not yet running after silent install; performing fallback relaunch"
      [void](Start-AppExe $appExe)
    }
  }
  exit 0
}

if ($exitCode -eq 2) {
  Write-UpdateLog "Installer aborted with guard exit code 2; relaunching existing app if available"
  [void](Start-AppExe $appExe)
  exit 2
}

if ($fallbackArgs) {
  Write-UpdateLog "Silent install exited with $exitCode; falling back to interactive installer"
  try {
    $fallbackProc = Start-VerifiedInstaller $installer $expectedSha $fallbackArgs
    if ($fallbackProc) { exit 0 }
  } catch {
    Write-UpdateLog ("Fallback interactive installer failed: " + $_.Exception.Message)
  }
}

[void](Start-AppExe $appExe)
exit $exitCode`;

const verifyAndReplacePortableAfterExit = `
$ErrorActionPreference = 'Stop'
$logFile = $env:FLINT_UPDATE_LOG
function Write-UpdateLog([string]$msg) {
  if (-not $logFile) { return }
  try {
    $dir = Split-Path -Parent $logFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
    $line = ("[{0}] {1}" -f ([DateTime]::UtcNow.ToString('o')), $msg)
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

Write-UpdateLog "Portable waiter started for quitting PID $env:FLINT_QUITTING_PID"
try { $parent = [Diagnostics.Process]::GetProcessById([int]$env:FLINT_QUITTING_PID) }
catch [ArgumentException] { $parent = $null }
if ($parent -and -not $parent.WaitForExit(300000)) { exit 1 }

$target = $env:FLINT_PORTABLE_TARGET
if (-not $target) { exit 1 }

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
  if ($digest -ne $env:FLINT_INSTALLER_SHA256) {
    Write-UpdateLog "Portable SHA-256 mismatch"
    exit 1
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
  Write-UpdateLog "Portable executable replaced cleanly; relaunching $target"
  Start-PortableExe $target
  exit 0
} catch {
  Write-UpdateLog ("Portable replace failed: " + $_.Exception.Message)
  if (Test-Path -LiteralPath $tmpNew) { Remove-Item -LiteralPath $tmpNew -Force -ErrorAction SilentlyContinue }
  if (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
    try { [IO.File]::Move($backup, $target) } catch {}
  }
  try { Start-PortableExe $target } catch {}
  exit 1
}`;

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
log "Replaced $TARGET_APP cleanly; relaunching"
/usr/bin/open -n "$TARGET_APP" --args --updated >/dev/null 2>&1 || true
exit 0`;

// Windows PowerShell can exit 0 without executing its script when launched
// with DETACHED_PROCESS. Conversely, a direct non-detached libuv child can die
// with Electron. Start a normal hidden platform waiter from a short-lived
// launcher and require its PID receipt before permitting the host to exit.
// Only the constant program goes on the command line, never the package path.
function buildWindowsArmWaiterCommand(workerScript: string): string {
  const encoded = Buffer.from(workerScript, 'utf16le').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = (Join-Path $PSHOME 'powershell.exe')
$info.Arguments = '-NoProfile -NonInteractive -EncodedCommand ${encoded}'
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $true
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
$waiter = [Diagnostics.Process]::Start($info)
[Console]::WriteLine($waiter.Id)`;
}

const armNsisWaiterCommand = buildWindowsArmWaiterCommand(verifyAndRunNsisAfterExit);
const armPortableWaiterCommand = buildWindowsArmWaiterCommand(verifyAndReplacePortableAfterExit);

export async function armInstallerWaiter(
  installer: string,
  sha256: string,
  quittingPid: number,
  options: WindowsInstallerHandoffOptions = {},
): Promise<number> {
  const exe = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const silent = options.silent !== false;
  const installDir = normalizeNsisDirArg(options.installDir);
  const appExe = options.appExePath?.trim() || '';
  const installerArgs = silent ? buildNsisSilentUpdateArgs(installDir) : '';
  const fallbackArgs = silent ? buildNsisInteractiveFallbackArgs(installDir) : '';
  const logPath = options.logPath === undefined ? defaultUpdateLogPath('win32') : (options.logPath ?? '');

  const { stdout } = await promisify(execFile)(
    exe,
    ['-NoProfile', '-NonInteractive', '-Command', armNsisWaiterCommand],
    {
      windowsHide: true,
      timeout: 15_000,
      env: {
        ...process.env,
        FLINT_QUITTING_PID: String(quittingPid),
        FLINT_INSTALLER: installer,
        FLINT_INSTALLER_SHA256: sha256,
        FLINT_INSTALL_DIR: installDir ?? '',
        FLINT_APP_EXE: appExe,
        FLINT_INSTALLER_ARGS: installerArgs,
        FLINT_INSTALLER_FALLBACK_ARGS: fallbackArgs,
        FLINT_UPDATE_LOG: logPath,
      },
    },
  );
  if (!/^[1-9]\d*$/.test(stdout.trim())) {
    throw new Error('Installer waiter did not acknowledge startup');
  }
  return Number(stdout.trim());
}

export async function armPortableReplaceWaiter(
  stagedExe: string,
  sha256: string,
  targetExePath: string,
  quittingPid: number,
  options: PortableReplaceHandoffOptions = {},
): Promise<number> {
  const exe = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const logPath = options.logPath === undefined ? defaultUpdateLogPath('win32') : (options.logPath ?? '');
  const { stdout } = await promisify(execFile)(
    exe,
    ['-NoProfile', '-NonInteractive', '-Command', armPortableWaiterCommand],
    {
      windowsHide: true,
      timeout: 15_000,
      env: {
        ...process.env,
        FLINT_QUITTING_PID: String(quittingPid),
        FLINT_INSTALLER: stagedExe,
        FLINT_INSTALLER_SHA256: sha256,
        FLINT_PORTABLE_TARGET: targetExePath,
        FLINT_UPDATE_LOG: logPath,
      },
    },
  );
  if (!/^[1-9]\d*$/.test(stdout.trim())) {
    throw new Error('Portable update waiter did not acknowledge startup');
  }
  return Number(stdout.trim());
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
): Promise<void> {
  await armInstallerWaiter(installer, sha256, process.pid, options);
}

export async function handOffPortableReplace(
  stagedExe: string,
  sha256: string,
  targetExePath: string,
  options: PortableReplaceHandoffOptions = {},
): Promise<void> {
  await armPortableReplaceWaiter(stagedExe, sha256, targetExePath, process.pid, options);
}

export async function handOffMacOsAppReplace(
  packagePath: string,
  sha256: string,
  targetAppPath: string,
  artifactKind: 'dmg' | 'archive',
  options: MacOsAppReplaceHandoffOptions = {},
): Promise<void> {
  await armMacOsAppReplaceWaiter(
    packagePath,
    sha256,
    targetAppPath,
    artifactKind,
    process.pid,
    options,
  );
}
