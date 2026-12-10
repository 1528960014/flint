<#
.SYNOPSIS
  One-command dev launcher for the Flint Electron desktop shell backed by flint-daemon.exe.

.DESCRIPTION
  Locates flint-daemon.exe (checking -DaemonBin, FLINT_DAEMON_BIN, CARGO_TARGET_DIR,
  E:\DevCache\cargo-target, and <repo>\target), ensures src/apps/electron dependencies
  are installed and dist/main.js + dist/preload.js are built when missing or stale,
  configures FLINT_RENDERER_URL or the built web-ui dist bundle, and launches Electron.

.EXAMPLE
  .\scripts\launch-electron-dev.ps1

.EXAMPLE
  .\scripts\launch-electron-dev.ps1 -RendererUrl http://localhost:1420

.EXAMPLE
  .\scripts\launch-electron-dev.ps1 -SmokeTest
#>
[CmdletBinding()]
param(
    [string]$RendererUrl = '',
    [string]$DaemonBin = '',
    [switch]$Release,
    [switch]$SmokeTest,
    [switch]$ForceBuild,
    [string[]]$ExtraArgs = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ElectronDir = Join-Path $RepoRoot 'src\apps\electron'

if (-not (Test-Path $ElectronDir)) {
    Write-Error "Electron shell directory not found: $ElectronDir"
    exit 1
}

# 1. Ensure Electron shell dependencies are installed locally without touching root pnpm-lock.yaml.
$ElectronExe = Join-Path $ElectronDir 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $ElectronExe)) {
    Write-Host '[flint-electron] Installing src/apps/electron dependencies...' -ForegroundColor Cyan
    $PreviousErrorAction = $ErrorActionPreference
    Push-Location $ElectronDir
    try {
        if (-not $env:ELECTRON_MIRROR) {
            $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
        }
        if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) {
            $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
        }
        $ErrorActionPreference = 'Continue'
        & npm install --no-audit --no-fund --no-package-lock
        $InstallExitCode = $LASTEXITCODE
        if ($InstallExitCode -ne 0) {
            $ErrorActionPreference = $PreviousErrorAction
            Write-Error "npm install failed with exit code $InstallExitCode"
            exit $InstallExitCode
        }
    } finally {
        $ErrorActionPreference = $PreviousErrorAction
        Pop-Location
    }
}

if (-not (Test-Path $ElectronExe)) {
    Write-Error "Electron executable still missing after install: $ElectronExe"
    exit 1
}

# 2. Rebuild dist/main.js and dist/preload.js when missing or stale.
$DistMain = Join-Path $ElectronDir 'dist\main.js'
$DistPreload = Join-Path $ElectronDir 'dist\preload.js'
$NeedsBuild = $ForceBuild.IsPresent -or (-not (Test-Path $DistMain)) -or (-not (Test-Path $DistPreload))

if (-not $NeedsBuild) {
    $OldestOutputTime = (Get-Item $DistMain).LastWriteTimeUtc
    $PreloadTime = (Get-Item $DistPreload).LastWriteTimeUtc
    if ($PreloadTime -lt $OldestOutputTime) {
        $OldestOutputTime = $PreloadTime
    }

    $SourceInputs = @(
        Get-ChildItem -Path (Join-Path $ElectronDir 'src') -Filter '*.ts' -File |
            Where-Object { $_.Name -notlike '*.test.ts' }
    )
    $PackageJsonPath = Join-Path $ElectronDir 'package.json'
    $TsConfigPath = Join-Path $ElectronDir 'tsconfig.json'
    if (Test-Path $PackageJsonPath) { $SourceInputs += Get-Item $PackageJsonPath }
    if (Test-Path $TsConfigPath) { $SourceInputs += Get-Item $TsConfigPath }

    foreach ($InputFile in $SourceInputs) {
        if ($InputFile.LastWriteTimeUtc -gt $OldestOutputTime) {
            $NeedsBuild = $true
            break
        }
    }
}

if ($NeedsBuild) {
    Write-Host '[flint-electron] Building dist/main.js and dist/preload.js...' -ForegroundColor Cyan
    $PreviousErrorAction = $ErrorActionPreference
    Push-Location $ElectronDir
    try {
        $ErrorActionPreference = 'Continue'
        & npm run build
        $BuildExitCode = $LASTEXITCODE
        if ($BuildExitCode -ne 0) {
            $ErrorActionPreference = $PreviousErrorAction
            Write-Error "Electron build failed with exit code $BuildExitCode"
            exit $BuildExitCode
        }
    } finally {
        $ErrorActionPreference = $PreviousErrorAction
        Pop-Location
    }
}

# 3. Locate flint-daemon.exe.
$ProfileOrder = if ($Release.IsPresent) { @('release', 'debug') } else { @('debug', 'release') }
$DaemonCandidates = New-Object System.Collections.Generic.List[string]

if ($DaemonBin) {
    $DaemonCandidates.Add($DaemonBin)
}
if ($env:FLINT_DAEMON_BIN) {
    $DaemonCandidates.Add($env:FLINT_DAEMON_BIN)
}
foreach ($Profile in $ProfileOrder) {
    if ($env:CARGO_TARGET_DIR) {
        $DaemonCandidates.Add((Join-Path $env:CARGO_TARGET_DIR "$Profile\flint-daemon.exe"))
    }
    $DaemonCandidates.Add((Join-Path 'E:\DevCache\cargo-target' "$Profile\flint-daemon.exe"))
    $DaemonCandidates.Add((Join-Path $RepoRoot "target\$Profile\flint-daemon.exe"))
}

$ResolvedDaemon = $null
foreach ($Candidate in $DaemonCandidates) {
    if ($Candidate -and (Test-Path $Candidate -PathType Leaf)) {
        $ResolvedDaemon = (Resolve-Path $Candidate).Path
        break
    }
}

if ($ResolvedDaemon) {
    $env:FLINT_DAEMON_BIN = $ResolvedDaemon
    Write-Host "[flint-electron] Daemon:   $ResolvedDaemon" -ForegroundColor Green
} else {
    if ($SmokeTest.IsPresent) {
        Write-Error 'flint-daemon.exe not found. Build it first with: node src/apps/electron/build-daemon.mjs'
        exit 1
    }
    Write-Warning 'flint-daemon.exe not found; launching in UI-only preview mode. Build with: node src/apps/electron/build-daemon.mjs'
}

# 4. Resolve renderer target (FLINT_RENDERER_URL or built web-ui dist).
if ($RendererUrl) {
    $env:FLINT_RENDERER_URL = $RendererUrl
}

if ($env:FLINT_RENDERER_URL) {
    Write-Host "[flint-electron] Renderer: $($env:FLINT_RENDERER_URL)" -ForegroundColor Green
} else {
    $RootDistIndex = Join-Path $RepoRoot 'dist\index.html'
    $WebUiDistIndex = Join-Path $RepoRoot 'src\web-ui\dist\index.html'
    if (Test-Path $RootDistIndex -PathType Leaf) {
        Write-Host "[flint-electron] Renderer: $RootDistIndex (via flint://app/)" -ForegroundColor Green
    } elseif (Test-Path $WebUiDistIndex -PathType Leaf) {
        Write-Host "[flint-electron] Renderer: $WebUiDistIndex (via flint://app/)" -ForegroundColor Green
    } else {
        Write-Warning 'No built web-ui dist/index.html found and FLINT_RENDERER_URL is unset. Run `pnpm run build:web` or pass `-RendererUrl http://localhost:1420`.'
    }
}

# 5. Launch Electron via its Node CLI wrapper so stdout/stderr and exit codes propagate reliably on Windows.
$ElectronCli = Join-Path $ElectronDir 'node_modules\electron\cli.js'
$ElectronArgs = New-Object System.Collections.Generic.List[string]
$ElectronArgs.Add('.')
if ($SmokeTest.IsPresent) {
    $ElectronArgs.Add('--flint-smoke-test')
}
foreach ($Arg in $ExtraArgs) {
    $ElectronArgs.Add($Arg)
}

Write-Host "[flint-electron] Launching Electron ($($ElectronArgs -join ' '))..." -ForegroundColor Cyan
$PreviousErrorAction = $ErrorActionPreference
Push-Location $ElectronDir
try {
    $ErrorActionPreference = 'Continue'
    & node $ElectronCli @ElectronArgs
    exit $LASTEXITCODE
} finally {
    $ErrorActionPreference = $PreviousErrorAction
    Pop-Location
}
