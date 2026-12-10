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
import { verifyDaemon } from './verify-daemon.mjs';

const scriptPath = fs.realpathSync(fileURLToPath(import.meta.url));
const __dirname = path.dirname(scriptPath);
const repoRoot = path.resolve(__dirname, '..', '..', '..');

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
  outDir = path.join(__dirname, 'dist', 'bin'),
  repoRootDir = repoRoot,
  preserveNewerOutput = true, // Developer helper contract; CLI and builder always replace.
  allowDebug = argv.includes('--allow-debug') || env.FLINT_ALLOW_DEBUG_DAEMON === '1',
  verify = null,
} = {}) {
  const isWin = platform === 'win32';
  const exeName = isWin ? 'flint-daemon.exe' : 'flint-daemon';
  const force = argv.includes('--force');
  const hasExplicitBin = env.FLINT_DAEMON_BIN != null;

  const targetDir = env.CARGO_TARGET_DIR ?? path.join(repoRootDir, 'target');
  const profiles = allowDebug ? ['release', 'debug'] : ['release'];
  // An explicit configuration is authoritative. A typo must not pick some
  // other binary merely because it happens to exist on the build machine.
  const candidates = hasExplicitBin
    ? [{ profile: 'custom', path: path.resolve(env.FLINT_DAEMON_BIN) }]
    : (targetDir.trim() ? profiles : []).map(profile => ({ profile, path: path.resolve(targetDir, profile, exeName) }));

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
        const relative = path.relative(path.join(root, candidate.profile), real);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) break;
      }
      resolved = { ...candidate, path: real };
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  if (!resolved) {
    console.error('[stage-daemon] No valid sidecar at the configured source. Build the repository release target or set FLINT_DAEMON_BIN.');
    return { status: 'missing' };
  }

  if (resolved.profile === 'debug') {
    console.warn(
      `[stage-daemon] Release binary not found; staging debug daemon from ${resolved.path}`,
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, exeName);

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
    if (typeof verify === 'function') {
      verify(outPath);
    }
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
  if (typeof verify === 'function') {
    verify(outPath);
  }
  return { status: 'staged', outPath, sourcePath: resolved.path };
}

// Builder hook: do not rely on a previous CLI invocation or its host platform.
export async function afterPack({ appOutDir, electronPlatformName, packager, targets }) {
  const resourcesDir = packager.getResourcesDir(appOutDir);
  const outDir = path.join(resourcesDir, 'bin');
  const relative = path.relative(appOutDir, resourcesDir);
  const expected = path.resolve(fs.realpathSync(appOutDir), relative);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      path.relative(expected, fs.realpathSync(resourcesDir)) !== '' ||
      fs.lstatSync(outDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('[stage-daemon] Refusing a redirected bundle resources directory.');
  }
  // Only the unpacked development command opts into a Cargo debug fallback.
  const unpacked = process.argv.includes('--dir') && targets.every(target => target.name === 'dir');
  const result = runStageDaemon({
    argv: [],
    allowDebug: unpacked, // An inherited development environment must not change a release source.
    platform: electronPlatformName,
    outDir,
    preserveNewerOutput: false,
    verify:
      electronPlatformName === process.platform && process.env.FLINT_SKIP_DAEMON_VERIFY !== '1'
        ? verifyDaemon
        : null,
  });
  if (result.status !== 'staged' || fs.readdirSync(outDir).length !== 1) {
    throw new Error('[stage-daemon] Expected only the selected daemon in the bundle bin directory.');
  }
  // Windows normally signs extraResources executables during the copy step.
  if (electronPlatformName === 'win32') {
    const { signAndEditExecutable, signExecutable } = packager.platformSpecificBuildOptions;
    if (signAndEditExecutable !== false && signExecutable !== false) {
      const sign = packager.signIf ?? packager.sign;
      await sign.call(packager, result.outPath);
    }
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
