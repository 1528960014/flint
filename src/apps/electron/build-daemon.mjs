#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { daemonProductEnv, windowsX64Target, writeWindowsBuildReceipt } from './windows-daemon-build.mjs';
import { resolveDarwinTargetTriple, runStageDaemon } from './stage-daemon.mjs';
import { normalizeDarwinArch, verifyDaemon } from './verify-daemon.mjs';

const rootDir = resolve(import.meta.dirname, '../../..');
const argv = process.argv.slice(2);
const stage = argv.includes('--stage');
const xwin = argv.includes('--xwin');
if (xwin && stage) throw new Error('Cross-build first; stage Windows binaries through electron-builder afterPack.');

function readCliOption(args, name) {
  const prefix = `--${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === `--${name}`) {
      return args[i + 1] ?? null;
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length) || null;
    }
  }
  return null;
}

const targetDir = resolve(rootDir, process.env.CARGO_TARGET_DIR || 'target');
const requestedArch = readCliOption(argv, 'arch') || process.env.FLINT_DAEMON_ARCH || null;
const requestedTarget =
  readCliOption(argv, 'target') ||
  process.env.FLINT_DAEMON_TARGET ||
  (xwin ? windowsX64Target : process.platform === 'darwin' && requestedArch ? resolveDarwinTargetTriple(requestedArch) : null);
if (xwin && (requestedTarget !== windowsX64Target || (requestedArch && requestedArch !== 'x64'))) {
  throw new Error('--xwin requires the Windows x64 MSVC target');
}
const requestedProfile =
  readCliOption(argv, 'profile') ||
  process.env.FLINT_DAEMON_PROFILE ||
  'release';

const isWindowsTarget = requestedTarget
  ? requestedTarget.includes('windows')
  : process.platform === 'win32';
const exeName = isWindowsTarget ? 'flint-daemon.exe' : 'flint-daemon';

let bin = stage && process.env.FLINT_DAEMON_BIN;
if (!bin) {
  const productEnv = daemonProductEnv();
  console.log('[build-daemon] Cargo product projection:', JSON.stringify(productEnv));
  // Spark embeds this generated asset using include_str!.
  await import('../../crates/flint/spark-runtime/src/builtin/assets/ppt-live/build-openbitfun.mjs');

  const cargoArgs = [...(xwin ? ['xwin'] : []), 'build', '--locked'];
  if (argv.includes('--offline')) cargoArgs.push('--offline');
  if (requestedProfile === 'release') {
    cargoArgs.push('--release');
  } else {
    cargoArgs.push('--profile', requestedProfile);
  }
  if (requestedTarget) {
    cargoArgs.push('--target', requestedTarget);
  }
  cargoArgs.push('--target-dir', targetDir, '-p', 'flint-daemon-rpc', '--bin', 'flint-daemon');

  console.log(`[build-daemon] Running: cargo ${cargoArgs.join(' ')}`);
  const build = spawnSync('cargo', cargoArgs, {
    cwd: rootDir,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, ...productEnv },
  });
  if (build.error) throw build.error;
  if (build.status !== 0) process.exit(build.status ?? 1);
  bin = requestedTarget
    ? resolve(targetDir, requestedTarget, requestedProfile, exeName)
    : resolve(targetDir, requestedProfile, exeName);
  if (requestedTarget === windowsX64Target) {
    writeWindowsBuildReceipt(bin, productEnv, requestedProfile);
  }
}

if (stage) {
  const expectedDarwinArch = process.platform === 'darwin'
    ? normalizeDarwinArch(requestedArch || requestedTarget)
    : null;
  const result = runStageDaemon({
    env: { ...process.env, FLINT_DAEMON_BIN: bin },
    arch: requestedArch,
    rustTarget: requestedTarget,
    profile: requestedProfile,
    preserveNewerOutput: false,
    verify: process.env.FLINT_SKIP_DAEMON_VERIFY === '1'
      ? null
      : (binPath) => verifyDaemon(binPath, { expectedArch: expectedDarwinArch }),
  });
  if (result.status === 'missing') {
    process.exitCode = 1;
  }
}
