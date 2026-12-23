#!/usr/bin/env node
/**
 * Stages the compiled Rust `flint-daemon` from an explicit source or the
 * checkout's Cargo target. The CLI writes dist/bin; electron-builder writes
 * directly into the target bundle without consuming the development output.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDarwinArch, verifyDaemon, verifyDarwinBinaryArch } from './verify-daemon.mjs';
import { ensureMacosAdhocSignature } from './sign-macos-adhoc.mjs';
import { verifyWindowsBuildReceipt } from './windows-daemon-build.mjs';

const scriptPath = fs.realpathSync(fileURLToPath(import.meta.url));
const __dirname = path.dirname(scriptPath);
const repoRoot = path.resolve(__dirname, '..', '..', '..');

// electron-builder passes numeric Arch enum values in afterPack (builder-util):
// 0 = ia32, 1 = x64, 2 = armv7l, 3 = arm64, 4 = universal.
const BUILDER_ARCH_ENUM = Object.freeze({
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
});

const DARWIN_TARGET_TRIPLES = Object.freeze({
  arm64: 'aarch64-apple-darwin',
  aarch64: 'aarch64-apple-darwin',
  'aarch64-apple-darwin': 'aarch64-apple-darwin',
  x64: 'x86_64-apple-darwin',
  x86_64: 'x86_64-apple-darwin',
  'x86_64-apple-darwin': 'x86_64-apple-darwin',
});

export function resolveArchName(arch) {
  if (typeof arch === 'number') {
    return BUILDER_ARCH_ENUM[arch] ?? null;
  }
  if (typeof arch === 'string' && arch.trim()) {
    return arch.trim();
  }
  return null;
}

export function resolveDarwinTargetTriple(archOrTriple) {
  if (!archOrTriple) return null;
  const key = String(archOrTriple).trim().toLowerCase();
  return DARWIN_TARGET_TRIPLES[key] ?? null;
}

function readCliOption(argv, name) {
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      return argv[i + 1] ?? null;
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length) || null;
    }
  }
  return null;
}

/**
 * Determines whether staging should skip overwriting an existing `dist/bin`
 * daemon binary because it is already newer than the resolved Cargo candidate.
 * Explicit `FLINT_DAEMON_BIN` or `--force` always overrides this protection.
 */
export function shouldSkipStagingOverwrite({
  outPath,
  resolvedPath,
  hasExplicitBin = false,
  force = false,
}) {
  if (hasExplicitBin || force || !outPath || !fs.existsSync(outPath)) {
    return { skip: false };
  }
  const outMtimeMs = fs.statSync(outPath).mtimeMs;
  const sourceMtimeMs = fs.statSync(resolvedPath).mtimeMs;
  if (outMtimeMs > sourceMtimeMs) {
    return { skip: true, outMtimeMs, sourceMtimeMs };
  }
  return { skip: false, outMtimeMs, sourceMtimeMs };
}

export function runStageDaemon({
  argv = process.argv.slice(2),
  env = process.env,
  platform = process.platform,
  arch = null,
  rustTarget = null,
  profile = null,
  outDir = path.join(__dirname, 'dist', 'bin'),
  repoRootDir = repoRoot,
  preserveNewerOutput = true, // Developer helper contract; CLI and builder always replace.
  allowDebug = argv.includes('--allow-debug') || env.FLINT_ALLOW_DEBUG_DAEMON === '1',
  verify = null,
} = {}) {
  const isWin = platform === 'win32';
  const isDarwin = platform === 'darwin';
  const exeName = isWin ? 'flint-daemon.exe' : 'flint-daemon';
  const force = argv.includes('--force');
  const hasExplicitBin = env.FLINT_DAEMON_BIN != null && env.FLINT_DAEMON_BIN !== '';

  const requestedArch = resolveArchName(arch ?? readCliOption(argv, 'arch') ?? env.FLINT_DAEMON_ARCH);
  const requestedTarget =
    rustTarget ??
    readCliOption(argv, 'target') ??
    env.FLINT_DAEMON_TARGET ??
    (isDarwin && requestedArch ? resolveDarwinTargetTriple(requestedArch) : null);
  const requestedProfile = profile ?? readCliOption(argv, 'profile') ?? env.FLINT_DAEMON_PROFILE ?? null;

  const targetDir = env.CARGO_TARGET_DIR ?? path.join(repoRootDir, 'target');
  const releaseProfiles = requestedProfile
    ? [requestedProfile]
    : ['flint-release', 'release'];
  const profiles = allowDebug && !releaseProfiles.includes('debug')
    ? [...releaseProfiles, 'debug']
    : releaseProfiles;

  // Build ordered candidate search roots:
  // 1. Explicit FLINT_DAEMON_BIN is authoritative (a typo never silently falls back).
  // 2. On target-qualified builds (e.g. target/aarch64-apple-darwin/flint-release/flint-daemon),
  //    check target/<triple>/<profile> before the default target/<profile>.
  const candidates = [];
  if (hasExplicitBin) {
    candidates.push({ profile: 'custom', targetTriple: requestedTarget, path: path.resolve(env.FLINT_DAEMON_BIN) });
  } else if (targetDir.trim()) {
    const targetSubdirs = [];
    if (requestedTarget) {
      targetSubdirs.push(requestedTarget);
    }
    // Fall back to default target/<profile> when no explicit target triple is set,
    // or when the requested triple matches the host architecture on macOS.
    const hostDarwinTriple = isDarwin ? resolveDarwinTargetTriple(process.arch) : null;
    if (!requestedTarget || !isDarwin || requestedTarget === hostDarwinTriple) {
      targetSubdirs.push(null);
    }
    for (const targetTriple of targetSubdirs) {
      for (const candidateProfile of profiles) {
        const segments = targetTriple
          ? [targetDir, targetTriple, candidateProfile, exeName]
          : [targetDir, candidateProfile, exeName];
        candidates.push({
          profile: candidateProfile,
          targetTriple,
          path: path.resolve(...segments),
        });
      }
    }
  }

  let resolved;
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate.path);
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size === 0) break;
      if (!hasExplicitBin) {
        // Only the selected Cargo profile is a source. In particular, a
        // redirected checkout target must not lead back into staged output.
        const root = env.CARGO_TARGET_DIR
          ? fs.realpathSync(targetDir)
          : path.join(fs.realpathSync(repoRootDir), 'target');
        const profileRoot = candidate.targetTriple
          ? path.join(root, candidate.targetTriple, candidate.profile)
          : path.join(root, candidate.profile);
        const relative = path.relative(profileRoot, real);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) break;
      }
      resolved = { ...candidate, path: real };
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  if (!resolved) {
    const tried = candidates.map(c => c.path).join(', ');
    console.error(
      `[stage-daemon] No valid sidecar at the configured source. Build the repository release target or set FLINT_DAEMON_BIN.${tried ? ` Checked: ${tried}` : ''}`,
    );
    return { status: 'missing' };
  }

  if (resolved.profile === 'debug') {
    console.warn(
      `[stage-daemon] Release binary not found; staging debug daemon from ${resolved.path}`,
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, exeName);

  const expectedDarwinArch = isDarwin
    ? normalizeDarwinArch(requestedArch ?? requestedTarget)
    : null;

  const runVerification = (binPath) => {
    if (isDarwin && process.platform === 'darwin') {
      verifyDarwinBinaryArch(binPath, { expectedArch: expectedDarwinArch, platform: 'darwin' });
    }
    if (typeof verify === 'function') {
      verify(binPath);
    }
  };

  const overwriteDecision = preserveNewerOutput && shouldSkipStagingOverwrite({
    outPath,
    resolvedPath: resolved.path,
    hasExplicitBin,
    force,
  });
  if (overwriteDecision && overwriteDecision.skip) {
    console.log(
      `[stage-daemon] Keeping existing newer ${exeName} at ${outPath} ` +
        `(${new Date(overwriteDecision.outMtimeMs).toISOString()}) instead of older ` +
        `${resolved.path} (${new Date(overwriteDecision.sourceMtimeMs).toISOString()}). ` +
        `Pass --force or set FLINT_DAEMON_BIN to overwrite.`,
    );
    runVerification(outPath);
    return { status: 'skipped', outPath, sourcePath: resolved.path };
  }

  // Replace the directory entry rather than following a stale destination symlink.
  const tmp = path.join(outDir, `.${exeName}.${randomUUID()}.tmp`);
  try {
    fs.copyFileSync(resolved.path, tmp, fs.constants.COPYFILE_EXCL);
    if (!isWin) fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, outPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  const stats = fs.statSync(outPath);
  console.log(
    `[stage-daemon] Staged ${exeName} (${(stats.size / (1024 * 1024)).toFixed(2)} MiB) from ${resolved.path} -> ${outPath}`,
  );
  runVerification(outPath);
  return { status: 'staged', outPath, sourcePath: resolved.path };
}

// Builder hook: do not rely on a previous CLI invocation or its host platform.
export async function afterPack({ appOutDir, arch, electronPlatformName, packager, targets }) {
  const resourcesDir = packager.getResourcesDir(appOutDir);
  const outDir = path.join(resourcesDir, 'bin');
  const relative = path.relative(appOutDir, resourcesDir);
  const expected = path.resolve(fs.realpathSync(appOutDir), relative);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      path.relative(expected, fs.realpathSync(resourcesDir)) !== '' ||
      fs.lstatSync(outDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('[stage-daemon] Refusing a redirected bundle resources directory.');
  }
  const archName = resolveArchName(arch);
  const rustTarget = electronPlatformName === 'darwin' ? resolveDarwinTargetTriple(archName) : null;
  const expectedDarwinArch = electronPlatformName === 'darwin' ? normalizeDarwinArch(archName) : null;

  // Only the unpacked development command opts into a Cargo debug fallback.
  const unpacked = process.argv.includes('--dir') && targets.every(target => target.name === 'dir');
  // A Linux packager cannot run a Windows ACP probe. Require a build receipt
  // tied to the actual staged bytes; never accept a bare cargo xwin output.
  const windowsRelease = electronPlatformName === 'win32' && !unpacked;
  const shouldProbe = electronPlatformName === process.platform &&
    (windowsRelease || process.env.FLINT_SKIP_DAEMON_VERIFY !== '1');
  const result = runStageDaemon({
    argv: [],
    allowDebug: unpacked, // An inherited development environment must not change a release source.
    platform: electronPlatformName,
    arch: archName,
    rustTarget,
    outDir,
    preserveNewerOutput: false,
    verify: shouldProbe
      ? (binPath) => verifyDaemon(binPath, { platform: electronPlatformName, expectedArch: expectedDarwinArch })
      : null,
  });
  if (result.status !== 'staged' || fs.readdirSync(outDir).length !== 1) {
    throw new Error('[stage-daemon] Expected only the selected daemon in the bundle bin directory.');
  }
  if (windowsRelease && process.platform !== 'win32') {
    verifyWindowsBuildReceipt(result.sourcePath, result.outPath, archName);
  }
  // Windows normally signs extraResources executables during the copy step.
  if (electronPlatformName === 'win32') {
    const { signAndEditExecutable, signExecutable } = packager.platformSpecificBuildOptions;
    if (signAndEditExecutable !== false && signExecutable !== false) {
      const sign = packager.signIf ?? packager.sign;
      await sign.call(packager, result.outPath);
    }
  }
  // macOS preview builds with CSC_IDENTITY_AUTO_DISCOVERY=false skip
  // electron-builder's sign/afterSign pipeline. Apply a valid bottom-up ad-hoc
  // signature here (before DMG/ZIP creation) so Apple Silicon can launch the app.
  if (electronPlatformName === 'darwin' && process.platform === 'darwin') {
    ensureMacosAdhocSignature({
      appOutDir,
      productFilename: packager?.appInfo?.productFilename,
    });
  }
}

const isMainModule = import.meta.main ?? (
  typeof process.argv[1] === 'string' && fs.existsSync(process.argv[1]) &&
  path.relative(fs.realpathSync(process.argv[1]), scriptPath) === ''
);

if (isMainModule) {
  const result = runStageDaemon({
    preserveNewerOutput: false,
    verify: process.env.FLINT_SKIP_DAEMON_VERIFY === '1' ? null : verifyDaemon,
  });
  if (result.status === 'missing') {
    process.exit(1);
  }
}
