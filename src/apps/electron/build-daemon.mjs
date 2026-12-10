#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { productBuildEnvironment } from '../../../scripts/product-customization/projections.mjs';
import { resolveProductDefinition } from '../../../scripts/product-customization/resolver.mjs';
import { runStageDaemon } from './stage-daemon.mjs';
import { verifyDaemon } from './verify-daemon.mjs';

const rootDir = resolve(import.meta.dirname, '../../..');
const stage = process.argv.includes('--stage');
const target = resolve(rootDir, process.env.CARGO_TARGET_DIR || 'target');
let bin = stage && process.env.FLINT_DAEMON_BIN;
if (!bin) {
  // The sidecar hosts the desktop product but exposes the family's CLI binary name.
  const desktop = productBuildEnvironment(resolveProductDefinition({ rootDir, member: 'desktop' }));
  const cli = resolveProductDefinition({ rootDir, member: 'cli' });
  const productEnv = { ...desktop, OPENBITFUN_PRODUCT_BINARY_NAME: cli.assembly.binaryName };
  console.log('[build-daemon] Cargo product projection:', JSON.stringify(productEnv));
  // Spark embeds this generated asset using include_str!.
  await import('../../crates/flint/spark-runtime/src/builtin/assets/ppt-live/build-openbitfun.mjs');
  const build = spawnSync(
    'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--target-dir',
      target,
      '-p',
      'flint-daemon-rpc',
      '--bin',
      'flint-daemon',
    ],
    {
      cwd: rootDir,
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, ...productEnv },
    },
  );
  if (build.error) throw build.error;
  if (build.status !== 0) process.exit(build.status ?? 1);
  bin = resolve(target, 'release', process.platform === 'win32' ? 'flint-daemon.exe' : 'flint-daemon');
}
if (stage) {
  const result = runStageDaemon({
    env: { ...process.env, FLINT_DAEMON_BIN: bin },
    preserveNewerOutput: false,
    verify: process.env.FLINT_SKIP_DAEMON_VERIFY === '1' ? null : verifyDaemon,
  });
  if (result.status === 'missing') {
    process.exitCode = 1;
  }
}
