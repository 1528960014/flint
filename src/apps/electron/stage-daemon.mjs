#!/usr/bin/env node
/**
 * Stages the compiled Rust `flint-daemon` sidecar binary into `dist/bin/`
 * prior to `electron-builder` packaging so `electron-builder.yml` works
 * seamlessly regardless of whether Cargo builds into `CARGO_TARGET_DIR`,
 * `E:\DevCache\cargo-target`, or `<repo>/target`.
 */
import fs from 'node:fs';
import { verifyDaemon } from './verify-daemon.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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
  verify = verifyDaemon,
} = {}) {
  const isWin = platform === 'win32';
  const exeName = isWin ? 'flint-daemon.exe' : 'flint-daemon';
  const allowDebug = argv.includes('--allow-debug') || env.FLINT_ALLOW_DEBUG_DAEMON === '1';
  const force = argv.includes('--force');
  const hasExplicitBin = Boolean(env.FLINT_DAEMON_BIN);

  const candidates = [];

  if (env.FLINT_DAEMON_BIN) {
    candidates.push({ label: 'FLINT_DAEMON_BIN', profile: 'custom', path: env.FLINT_DAEMON_BIN });
  }

  const pushProfile = profile => {
    if (env.CARGO_TARGET_DIR) {
      candidates.push({
        label: `CARGO_TARGET_DIR/${profile}`,
        profile,
        path: path.join(env.CARGO_TARGET_DIR, profile, exeName),
      });
    }
    if (isWin) {
      candidates.push({
        label: `E:\\DevCache\\cargo-target\\${profile}`,
        profile,
        path: path.join('E:\\DevCache\\cargo-target', profile, exeName),
      });
    }
    candidates.push({
      label: `target/${profile}`,
      profile,
      path: path.join(repoRootDir, 'target', profile, exeName),
    });
  };

  if (!hasExplicitBin) {
    pushProfile('release');
    if (allowDebug) pushProfile('debug');
  }

  const resolved = candidates.find(entry => entry.path && fs.existsSync(entry.path));
  if (!resolved) {
    console.error('[stage-daemon] Could not locate compiled flint-daemon binary.');
    console.error('[stage-daemon] Checked locations:');
    for (const entry of candidates) {
      console.error(`  - (${entry.label}) ${entry.path}`);
    }
    console.error(
      '[stage-daemon] Build it first with: node src/apps/electron/build-daemon.mjs (or set FLINT_DAEMON_BIN).',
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

  const overwriteDecision = shouldSkipStagingOverwrite({
    outPath,
    resolvedPath: resolved.path,
    hasExplicitBin,
    force,
  });
  if (overwriteDecision.skip) {
    verify(outPath);
    console.log(
      `[stage-daemon] Keeping existing newer ${exeName} at ${outPath} ` +
        `(${new Date(overwriteDecision.outMtimeMs).toISOString()}) instead of older ` +
        `${resolved.path} (${new Date(overwriteDecision.sourceMtimeMs).toISOString()}). ` +
        `Pass --force or set FLINT_DAEMON_BIN to overwrite.`,
    );
    return { status: 'skipped', outPath, sourcePath: resolved.path };
  }

  fs.copyFileSync(resolved.path, outPath);
  if (!isWin) {
    fs.chmodSync(outPath, 0o755);
  }

  verify(outPath);
  const stats = fs.statSync(outPath);
  console.log(
    `[stage-daemon] Staged ${exeName} (${(stats.size / (1024 * 1024)).toFixed(2)} MiB) from ${resolved.path} -> ${outPath}`,
  );
  return { status: 'staged', outPath, sourcePath: resolved.path };
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const result = runStageDaemon();
  if (result.status === 'missing') {
    process.exit(1);
  }
}
