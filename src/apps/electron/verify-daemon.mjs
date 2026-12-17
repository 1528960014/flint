#!/usr/bin/env node
// Exercise the binary that will actually ship, not the file name, mtime or Cargo log.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoot, sandboxEnv, seed } from './tests/regression/sandbox.mjs';

const self = fileURLToPath(import.meta.url);

const DARWIN_ARCH_ALIASES = Object.freeze({
  arm64: 'arm64',
  aarch64: 'arm64',
  'aarch64-apple-darwin': 'arm64',
  x64: 'x86_64',
  x86_64: 'x86_64',
  'x86_64-apple-darwin': 'x86_64',
  universal: 'universal',
});

export function normalizeDarwinArch(arch) {
  if (!arch) return null;
  const key = String(arch).trim().toLowerCase();
  return DARWIN_ARCH_ALIASES[key] ?? null;
}

/**
 * Verifies a macOS Mach-O binary's executable bit and CPU architecture slices
 * using `lipo -archs` (falling back to `file -b`) so arm64 and x86_64 packages
 * can never accidentally bundle the wrong daemon architecture.
 */
export function verifyDarwinBinaryArch(binary, { expectedArch = null, platform = process.platform } = {}) {
  if (platform !== 'darwin') {
    return { skipped: true, reason: 'non-darwin' };
  }
  const bin = fs.realpathSync(binary);
  const stat = fs.statSync(bin);
  assert.ok(stat.isFile() && stat.size > 0, `Daemon binary is missing or empty: ${bin}`);
  assert.ok((stat.mode & 0o111) !== 0, `Daemon binary is not executable (mode ${stat.mode.toString(8)}): ${bin}`);

  const normalizedExpected = normalizeDarwinArch(expectedArch);
  if (expectedArch && !normalizedExpected) {
    throw new Error(`Unsupported macOS architecture expectation: ${expectedArch}`);
  }

  let detectedArchs = [];
  const lipo = spawnSync('lipo', ['-archs', bin], { encoding: 'utf8' });
  if (!lipo.error && lipo.status === 0) {
    detectedArchs = String(lipo.stdout).trim().split(/\s+/).filter(Boolean);
  } else {
    const fileRes = spawnSync('file', ['-b', bin], { encoding: 'utf8' });
    if (fileRes.error || fileRes.status !== 0) {
      const detail = lipo.stderr || fileRes.stderr || lipo.error?.message || fileRes.error?.message || 'unknown error';
      throw new Error(`Unable to inspect Mach-O architecture of ${bin}: ${detail}`);
    }
    const desc = String(fileRes.stdout);
    assert.ok(/Mach-O/i.test(desc), `Expected a Mach-O executable at ${bin}, got: ${desc.trim()}`);
    if (/\barm64\b/i.test(desc)) detectedArchs.push('arm64');
    if (/\bx86_64\b/i.test(desc)) detectedArchs.push('x86_64');
  }

  assert.ok(detectedArchs.length > 0, `Could not determine Mach-O architecture slices for ${bin}`);

  if (normalizedExpected === 'universal') {
    assert.ok(
      detectedArchs.includes('arm64') && detectedArchs.includes('x86_64'),
      `Expected universal Mach-O (arm64 + x86_64) at ${bin}, found: ${detectedArchs.join(', ')}`,
    );
  } else if (normalizedExpected) {
    assert.ok(
      detectedArchs.includes(normalizedExpected),
      `Mach-O architecture mismatch for ${bin}: expected ${normalizedExpected}, found [${detectedArchs.join(', ')}]`,
    );
  }

  console.log(`[verify-daemon] Verified Mach-O architecture [${detectedArchs.join(', ')}] for ${bin}`);
  return { skipped: false, archs: detectedArchs };
}

export function verifyDaemon(binary, options = {}) {
  const bin = fs.realpathSync(binary);
  const platform = options.platform ?? process.platform;
  const expectedArch = options.expectedArch ?? process.env.FLINT_DAEMON_ARCH ?? null;

  if (platform === 'darwin') {
    verifyDarwinBinaryArch(bin, { expectedArch, platform });
    // Skip spawning a foreign-architecture binary during cross-arch packaging
    // (e.g. packaging x86_64 on an arm64 host without Rosetta); arch verification
    // above already proved the Mach-O slice matches the target package.
    const hostArch = normalizeDarwinArch(process.arch);
    const targetArch = normalizeDarwinArch(expectedArch);
    if (targetArch && targetArch !== 'universal' && hostArch && targetArch !== hostArch && options.probeCrossArch !== true) {
      console.log(
        `[verify-daemon] Skipping runtime probe for cross-arch macOS daemon (${targetArch} on ${hostArch} host).`,
      );
      return;
    }
  }

  const root = createRoot();
  try {
    const env = sandboxEnv(root, bin, 9);
    seed(root, env);
    const run = spawnSync(process.execPath, [self, '--probe'], {
      env,
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 90_000,
    });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, 'Flint configuration probe failed: ' + bin);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

function parseCliArgs(args) {
  let binary = null;
  let expectedArch = null;
  let archOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--arch-only') {
      archOnly = true;
    } else if (arg === '--arch') {
      expectedArch = args[++i] ?? null;
    } else if (arg.startsWith('--arch=')) {
      expectedArch = arg.slice('--arch='.length);
    } else if (!arg.startsWith('-') && !binary) {
      binary = arg;
    }
  }
  return { binary, expectedArch, archOnly };
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  if (process.argv[2] === '--probe') {
    assert.equal(process.cwd(), process.env.FLINT_GATE_ROOT);
    const { FlintDaemonClient } = await import('./src/daemonClient.ts');
    const daemon = new FlintDaemonClient({ onHostEvent() {}, requestTimeoutMs: 30_000 });
    daemon.start();
    try {
      await daemon.invoke('initialize_acp_clients');
      const clients = await daemon.invoke('get_acp_clients');
      assert.ok(
        Array.isArray(clients) && clients.some(c => c.id === 'gate'),
        'isolated Flint ACP config was not loaded',
      );
      console.log(
        '[verify-daemon] Flint config initialized and isolated ACP client found:',
        process.env.FLINT_DAEMON_BIN,
      );
    } finally {
      await daemon.stopAndWait();
    }
  } else {
    const { binary, expectedArch, archOnly } = parseCliArgs(process.argv.slice(2));
    assert.ok(binary, 'Usage: node verify-daemon.mjs <path-to-flint-daemon> [--arch arm64|x64|x86_64|universal] [--arch-only]');
    if (archOnly) {
      verifyDarwinBinaryArch(binary, { expectedArch });
    } else {
      verifyDaemon(binary, { expectedArch });
    }
  }
}
