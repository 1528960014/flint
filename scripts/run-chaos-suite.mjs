#!/usr/bin/env node
/**
 * Flint Chaos & Scale Regression Suite Runner (Lane 13)
 *
 * Safety-first entrypoint for running the three chaos stress modules:
 *   1. Frontend long-conversation / 20MB diff / virtualizer chaos (Vitest)
 *   2. Rust `flint-super-agent` SQLite WAL 10x kill-recovery chaos (`cargo test`)
 *   3. Rust `flint-collab-room` 30s partition & idempotency chaos (`cargo test`)
 *
 * By default this script REFUSES to execute heavy Vitest/Cargo suites on local
 * developer workstations (Windows/macOS always refused; Linux requires both a
 * recognized remote build host / explicit `FLINT_CHAOS_BUILD_HOST=1` AND
 * >= 24 GiB RAM) unless `--allow-local` is explicitly passed.
 * Use `--print-remote` (or `--ssh <host>`) to run on `gpu05`.
 *
 * Usage:
 *   node scripts/run-chaos-suite.mjs --print-remote
 *   node scripts/run-chaos-suite.mjs --ssh gpu05 --remote-dir ~/flint-desktop-preview-build
 *   node scripts/run-chaos-suite.mjs --allow-local [--only frontend|wal|collab]
 */

import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIN_SAFE_MEMORY_GIB = 24;

const SUITES = {
  frontend: {
    label: 'Frontend FlowChat Scale, Inactive-Tab & 20MB Diff Chaos',
    cwd: ROOT,
    remoteCmd:
      'pnpm --dir src/web-ui run test:run -- src/flow_chat/__tests__/chaosScalePerformance.test.ts',
    command: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    args: [
      '--dir',
      'src/web-ui',
      'run',
      'test:run',
      '--',
      'src/flow_chat/__tests__/chaosScalePerformance.test.ts',
    ],
  },
  wal: {
    label: 'Rust Super-Agent SQLite WAL 10x Kill-Recovery Chaos',
    cwd: ROOT,
    remoteCmd:
      'cargo test -p flint-super-agent --test chaos_wal_recovery -- --nocapture',
    command: 'cargo',
    args: [
      'test',
      '-p',
      'flint-super-agent',
      '--test',
      'chaos_wal_recovery',
      '--',
      '--nocapture',
    ],
  },
  collab: {
    label: 'Rust Collab-Room 30s Disconnect, SyncVector & Idempotency Chaos',
    cwd: ROOT,
    remoteCmd:
      'cargo test -p flint-collab-room --test chaos_reconnect_idempotency -- --nocapture',
    command: 'cargo',
    args: [
      'test',
      '-p',
      'flint-collab-room',
      '--test',
      'chaos_reconnect_idempotency',
      '--',
      '--nocapture',
    ],
  },
};

function parseArgs(argv) {
  const opts = {
    allowLocal: false,
    printRemote: false,
    sshHost: '',
    remoteDir: process.env.FLINT_REMOTE_DIR || '~/flint',
    only: [],
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--allow-local') {
      opts.allowLocal = true;
    } else if (arg === '--print-remote') {
      opts.printRemote = true;
    } else if (arg === '--ssh') {
      opts.sshHost = argv[++i] || '';
    } else if (arg === '--remote-dir') {
      opts.remoteDir = argv[++i] || opts.remoteDir;
    } else if (arg === '--only') {
      const raw = argv[++i] || '';
      opts.only = raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function selectSuites(only) {
  const allKeys = Object.keys(SUITES);
  if (only.length === 0) return allKeys;
  for (const key of only) {
    if (!SUITES[key]) {
      console.error(`Unknown suite "${key}". Valid suites: ${allKeys.join(', ')}`);
      process.exit(2);
    }
  }
  return only;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function quoteRemoteDirForShell(remoteDir) {
  const raw = String(remoteDir || '').trim();
  if (raw === '~') return '$HOME';
  if (raw.startsWith('~/')) {
    return `"$HOME/"${shellQuote(raw.slice(2))}`;
  }
  return shellQuote(raw);
}

function buildRemoteShellCommand(remoteDir, keys) {
  const steps = keys.map(key => {
    const suite = SUITES[key];
    return `echo ${shellQuote(`=== [CHAOS] ${suite.label} ===`)} && (${suite.remoteCmd})`;
  });
  return `set -euo pipefail && cd ${quoteRemoteDirForShell(remoteDir)} && ${steps.join(' && ')}`;
}

function printHelp() {
  console.log(`Flint Chaos & Scale Suite Runner (Lane 13)

Usage:
  node scripts/run-chaos-suite.mjs --print-remote [--remote-dir <path>] [--only frontend,wal,collab]
  node scripts/run-chaos-suite.mjs --ssh gpu05 [--remote-dir <path>] [--only frontend,wal,collab]
  node scripts/run-chaos-suite.mjs --allow-local [--only frontend,wal,collab]

Safety Guard:
  Always refuses local execution on Windows/macOS unless --allow-local is passed.
  On Linux, requires both a recognized remote build host (e.g. hostname contains "gpu05",
  CI=true, or FLINT_CHAOS_BUILD_HOST=1) AND >= ${MIN_SAFE_MEMORY_GIB} GiB RAM unless --allow-local is passed.`);
}

function isLikelyRemoteBuildHost() {
  // Windows and macOS developer workstations must never run heavy chaos suites implicitly.
  if (process.platform !== 'linux') {
    return false;
  }
  const host = os.hostname().toLowerCase();
  const totalGib = os.totalmem() / (1024 ** 3);
  const recognizedBuildHost =
    host.includes('gpu05') ||
    process.env.FLINT_CHAOS_BUILD_HOST === '1' ||
    process.env.CI === 'true';
  return recognizedBuildHost && totalGib >= MIN_SAFE_MEMORY_GIB;
}
function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const keys = selectSuites(opts.only);
  const remoteShell = buildRemoteShellCommand(opts.remoteDir, keys);

  if (opts.printRemote) {
    console.log('# Recommended gpu05 remote execution command:');
    console.log(`ssh gpu05 ${shellQuote(remoteShell)}`);
    process.exit(0);
  }

  if (opts.sshHost) {
    console.log(`[chaos-suite] Dispatching ${keys.join(', ')} to ${opts.sshHost}:${opts.remoteDir} ...`);
    const res = spawnSync('ssh', [opts.sshHost, remoteShell], {
      stdio: 'inherit',
      cwd: ROOT,
    });
    process.exit(res.status ?? 1);
  }

  const totalGib = (os.totalmem() / (1024 ** 3)).toFixed(1);
  if (!opts.allowLocal && !isLikelyRemoteBuildHost()) {
    console.error(
      `[chaos-suite] REFUSED to run heavy chaos stress tests locally on "${os.hostname()}" (${process.platform}, ${totalGib} GiB RAM; requires Linux remote build host + >= ${MIN_SAFE_MEMORY_GIB} GiB RAM).\n` +
        `Run on gpu05 instead:\n\n` +
        `  ssh gpu05 ${shellQuote(remoteShell)}\n\n` +
        `Or pass --allow-local if you intentionally accept high CPU/RAM usage on this machine.`,
    );
    process.exit(2);
  }

  const summary = [];
  let failed = false;

  for (const key of keys) {
    const suite = SUITES[key];
    console.log(`\n=== [CHAOS] ${suite.label} ===`);
    const started = Date.now();
    const res = spawnSync(suite.command, suite.args, {
      cwd: suite.cwd,
      stdio: 'inherit',
      shell: process.platform === 'win32' && suite.command.endsWith('.cmd'),
      env: process.env,
    });
    const durationMs = Date.now() - started;
    const ok = res.status === 0;
    summary.push({ key, label: suite.label, ok, status: res.status, durationMs });
    if (!ok) {
      failed = true;
    }
  }

  console.log('\n=== [CHAOS] Summary ===');
  for (const row of summary) {
    const tag = row.ok ? 'PASS' : `FAIL (exit ${row.status})`;
    console.log(`- [${tag}] ${row.key}: ${row.label} (${row.durationMs} ms)`);
  }

  process.exit(failed ? 1 : 0);
}

main();
