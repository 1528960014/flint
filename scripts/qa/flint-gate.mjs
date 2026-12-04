#!/usr/bin/env node
/**
 * Flint stabilization gate.
 *
 * Runs the static checks, frontend checks, Rust tests, and the optional browser
 * smoke. Every step runs even when an earlier step fails; the Markdown report is
 * always written under the gate report directory and the process exits non-zero
 * when any step fails.
 *
 * Usage:
 *   pnpm flint:gate
 *   pnpm flint:gate --skip-rust
 *   pnpm flint:gate --skip-rust --e2e
 *   pnpm flint:gate --report-dir tmp/flint-qa-shots/gate
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_REPORT_DIR = path.join(ROOT, 'tmp', 'flint-qa-shots', 'gate');
const DEFAULT_CARGO_TARGET_DIR = process.env.CARGO_TARGET_DIR || path.join(ROOT, 'target');
const DEFAULT_E2E_DIST = path.join(ROOT, 'dist');
const E2E_SCRIPT = path.join(ROOT, 'scripts', 'qa', 'e2e', 'flint_e2e.py');
const BRAND_SCRIPT = path.join(ROOT, 'scripts', 'qa', 'brand-scan.mjs');
const IPC_SCRIPT = path.join(ROOT, 'scripts', 'qa', 'ipc-dangling-check.mjs');
const OUTBOUND_SCRIPT = path.join(ROOT, 'scripts', 'qa', 'outbound-allowlist-check.mjs');

const isWindows = process.platform === 'win32';
const pnpm = isWindows ? 'pnpm.cmd' : 'pnpm';

function parseArgs(argv) {
  const options = {
    skipRust: false,
    e2e: false,
    reportDir: process.env.FLINT_GATE_REPORT_DIR || DEFAULT_REPORT_DIR,
    e2eDist: process.env.FLINT_E2E_DIST || DEFAULT_E2E_DIST,
    e2eChrome: process.env.FLINT_CHROME || '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: pnpm flint:gate [--skip-rust] [--e2e] [--report-dir <dir>] [--e2e-dist <dir>] [--chrome <path>]',
      );
      process.exit(0);
    }
    if (arg === '--skip-rust') {
      options.skipRust = true;
    } else if (arg === '--e2e') {
      options.e2e = true;
    } else if (arg === '--report-dir') {
      options.reportDir = argv[++index];
    } else if (arg === '--e2e-dist') {
      options.e2eDist = argv[++index];
    } else if (arg === '--chrome') {
      options.e2eChrome = argv[++index];
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function isoNow() {
  return new Date().toISOString();
}

function tail(text, limit = 6000) {
  if (!text) return '';
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '');
  return clean.length > limit ? clean.slice(clean.length - limit) : clean;
}

function run(command, args, { env = {}, cwd = ROOT } = {}) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    shell: isWindows && command.endsWith('.cmd'),
    windowsHide: true,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    durationMs: Date.now() - started,
  };
}

function parseJsonOutput(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function step(status, name, details, durationMs = 0, output = '') {
  return { status, name, details, durationMs, output };
}

function legacyBrandStep() {
  const result = run(process.execPath, [BRAND_SCRIPT, '--json']);
  const report = parseJsonOutput(result);
  if (!report) {
    return step(
      'FAIL',
      'brand-scan',
      `scan did not produce JSON (exit ${result.status})`,
      result.durationMs,
      `${result.stdout}\n${result.stderr}`,
    );
  }
  const allowlistErrors = report.allowlistErrors || [];
  const pass = result.status === 0 && report.totalViolations === 0 && allowlistErrors.length === 0;
  const scopes = Object.entries(report.scannedScopes || {})
    .map(([scope, data]) => `${scope}=${data.violations}`)
    .join(', ');
  return step(
    pass ? 'PASS' : 'FAIL',
    'brand-scan',
    `violations=${report.totalViolations}; scopes: ${scopes}; allowlistErrors=${allowlistErrors.length}`,
    result.durationMs,
    allowlistErrors.map((error) => String(error)).join('\n'),
  );
}

function ipcStep() {
  const result = run(process.execPath, [IPC_SCRIPT, '--json']);
  const report = parseJsonOutput(result);
  if (!report) {
    return step(
      'FAIL',
      'ipc-dangling',
      `check did not produce JSON (exit ${result.status})`,
      result.durationMs,
      `${result.stdout}\n${result.stderr}`,
    );
  }
  const dangling = report.dangling || [];
  const unresolved = report.unresolved || [];
  const allowlistErrors = report.allowlistErrors || [];
  const unknownAllowEntries = report.unknownAllowEntries || [];
  const pass =
    result.status === 0
    && dangling.length === 0
    && unresolved.length === 0
    && allowlistErrors.length === 0
    && unknownAllowEntries.length === 0;
  const details = [
    `registered=${report.registeredCommands}`,
    `declared=${report.declaredCommands}`,
    `invoked=${report.invokedCommands}`,
    `dangling=${dangling.length}`,
    `unresolved=${unresolved.length}`,
    `allowlisted=${(report.danglingAllowlisted || []).length + (report.unresolvedAllowlisted || []).length}`,
  ].join('; ');
  const output = [
    'Dangling (registered, not invoked):',
    ...dangling.map((entry) => `  ${entry.command}${entry.file ? ` (${entry.file}:${entry.line})` : ''}`),
    'Unresolved (invoked, not registered):',
    ...unresolved.map((entry) => `  ${entry.command}${entry.file ? ` (${entry.file}:${entry.line})` : ''}`),
    ...allowlistErrors.map((error) => `Allowlist error: ${JSON.stringify(error)}`),
    ...unknownAllowEntries.map((error) => `Unknown allowlist entry: ${JSON.stringify(error)}`),
  ].join('\n');
  return step(pass ? 'PASS' : 'FAIL', 'ipc-dangling', details, result.durationMs, output);
}

function outboundStep() {
  if (!existsSync(OUTBOUND_SCRIPT)) {
    return step('SKIPPED', 'outbound-allowlist', 'scripts/qa/outbound-allowlist-check.mjs not present (S2 work)');
  }
  const result = run(process.execPath, [OUTBOUND_SCRIPT]);
  return step(
    result.status === 0 ? 'PASS' : 'FAIL',
    'outbound-allowlist',
    `exit=${result.status}`,
    result.durationMs,
    `${result.stdout}\n${result.stderr}`,
  );
}

function pnpmStep(name, args, env = {}) {
  const result = run(pnpm, args, { env });
  return step(
    result.status === 0 ? 'PASS' : 'FAIL',
    name,
    `exit=${result.status}${result.signal ? `; signal=${result.signal}` : ''}`,
    result.durationMs,
    `${result.stdout}\n${result.stderr}`,
  );
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function cargoProcesses() {
  if (isWindows) {
    const result = run('tasklist', ['/FO', 'CSV', '/NH']);
    return (result.stdout.match(/(?:^|\r?\n)"(cargo|rustc)\.exe"/g) || []).map((line) =>
      line.replace(/["\r\n]/g, ''),
    );
  }
  const result = run('pgrep', ['-a', '(^|/)(cargo|rustc)$']);
  return result.status === 0 ? result.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
}

function waitForCargoIdle(maxWaitMs) {
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    const running = cargoProcesses();
    if (running.length === 0) return null;
    console.log(`Waiting for existing cargo/rustc process: ${running.join(', ')}`);
    sleep(15_000);
  }
  return cargoProcesses();
}

function cargoStep() {
  const timeoutMs = 30 * 60 * 1000;
  const running = waitForCargoIdle(timeoutMs);
  if (running && running.length > 0) {
    return step(
      'FAIL',
      'cargo-test',
      'another cargo/rustc process is still running; refusing to start a second build',
      0,
      running.join('\n'),
    );
  }
  const result = run('cargo', ['test', '--workspace'], {
    env: {
      CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || DEFAULT_CARGO_TARGET_DIR,
      CARGO_INCREMENTAL: '0',
    },
  });
  return step(
    result.status === 0 ? 'PASS' : 'FAIL',
    'cargo-test',
    `cargo test --workspace; exit=${result.status}`,
    result.durationMs,
    `${result.stdout}\n${result.stderr}`,
  );
}

function e2eStep(options, stamp) {
  if (!options.e2e) {
    return step('SKIPPED', 'e2e-smoke', 'pass --e2e to run against a built frontend dist');
  }
  if (!existsSync(E2E_SCRIPT)) {
    return step('FAIL', 'e2e-smoke', `${E2E_SCRIPT} not found`);
  }
  const outDir = path.join(options.reportDir, `e2e-${stamp}`);
  const args = [E2E_SCRIPT, '--dist', options.e2eDist, '--out', outDir];
  if (options.e2eChrome) args.push('--chrome', options.e2eChrome);
  const result = run('python', args);
  return step(
    result.status === 0 ? 'PASS' : 'FAIL',
    'e2e-smoke',
    `dist=${options.e2eDist}; out=${outDir}; exit=${result.status}`,
    result.durationMs,
    `${result.stdout}\n${result.stderr}`,
  );
}

function mdCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br>')
    .slice(0, 1200);
}

function writeReport(options, stamp, steps, extra) {
  mkdirSync(options.reportDir, { recursive: true });
  const reportPath = path.join(options.reportDir, `${stamp}.md`);
  const failed = steps.filter((entry) => entry.status === 'FAIL');
  const lines = [
    `# Flint gate - ${isoNow()}`,
    '',
    `- Root: \`${ROOT}\``,
    `- Branch: \`${extra.branch}\``,
    `- HEAD: \`${extra.head}\``,
    `- Options: \`${extra.options}\``,
    `- Result: **${failed.length === 0 ? 'PASS' : 'FAIL'}** (${failed.length} failed step(s))`,
    '',
    '| Step | Status | Duration | Details |',
    '|---|---|---:|---|',
    ...steps.map(
      (entry) =>
        `| ${mdCell(entry.name)} | ${entry.status} | ${Math.round(entry.durationMs / 1000)}s | ${mdCell(entry.details)} |`,
    ),
    '',
    '## Baselines',
    '',
    ...(extra.baselines || []),
    '',
    '## Failed step output',
    '',
  ];
  if (failed.length === 0) {
    lines.push('No failed steps.', '');
  } else {
    for (const entry of failed) {
      lines.push(`### ${entry.name}`, '', '```text', tail(entry.output || entry.details, 12_000), '```', '');
    }
  }
  writeFileSync(reportPath, `${lines.join('\n')}\n`, 'utf8');
  return reportPath;
}

function branchAndHead() {
  const branch = run('git', ['branch', '--show-current']).stdout.trim() || '<detached>';
  const head = run('git', ['rev-parse', 'HEAD']).stdout.trim() || '<unknown>';
  return { branch, head };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const stamp = timestamp();
  const steps = [];

  console.log(`Flint gate ${stamp}`);
  console.log(`Root: ${ROOT}`);
  if (options.skipRust) console.log('Rust tests: skipped (--skip-rust)');
  if (!options.e2e) console.log('E2E: skipped (pass --e2e to run)');

  const recordStep = (entry) => {
    steps.push(entry);
    console.log(
      `${entry.status.padEnd(8)} ${entry.name.padEnd(24)} ${Math.round(entry.durationMs / 1000)}s  ${entry.details}`,
    );
    return entry;
  };
  const runStep = (name, factory) => {
    console.log(`RUN ${name}`);
    return recordStep(factory());
  };

  runStep('brand-scan', legacyBrandStep);
  runStep('ipc-dangling', ipcStep);
  runStep('outbound-allowlist', outboundStep);
  runStep('type-check:web', () => pnpmStep('type-check:web', ['run', 'type-check:web']));
  runStep('web-ui-test:run', () => pnpmStep('web-ui-test:run', ['--dir', 'src/web-ui', 'run', 'test:run']));
  runStep('i18n:audit', () => pnpmStep('i18n:audit', ['run', 'i18n:audit']));
  runStep('theme:color-audit:all', () => pnpmStep('theme:color-audit:all', ['run', 'theme:color-audit:all']));
  runStep('capabilities:check', () => {
    // capabilities:check runs `cargo run` to export the compiled registries, so
    // --skip-rust must skip it instead of starting a Rust build.
    if (options.skipRust) {
      return step('SKIPPED', 'capabilities:check', 'requires cargo; --skip-rust');
    }
    return pnpmStep('capabilities:check', ['run', 'capabilities:check']);
  });

  runStep('cargo-test', () => {
    if (options.skipRust) return step('SKIPPED', 'cargo-test', '--skip-rust');
    return cargoStep();
  });

  runStep('e2e-smoke', () => e2eStep(options, stamp));

  const extra = {
    ...branchAndHead(),
    options: [
      options.skipRust ? '--skip-rust' : '',
      options.e2e ? '--e2e' : '',
      `--report-dir ${options.reportDir}`,
    ]
      .filter(Boolean)
      .join(' '),
    baselines: [],
  };

  const brand = steps.find((entry) => entry.name === 'brand-scan');
  const ipc = steps.find((entry) => entry.name === 'ipc-dangling');
  if (ipc) {
    extra.baselines.push('### IPC', '', '```text', ipc.details, '```', '');
  }
  if (brand) {
    extra.baselines.push('### Brand', '', '```text', brand.details, '```', '');
  }

  const reportPath = writeReport(options, stamp, steps, extra);
  console.log(`Report: ${reportPath}`);

  const failed = steps.filter((entry) => entry.status === 'FAIL');
  if (failed.length > 0) {
    console.error(`Gate failed: ${failed.map((entry) => entry.name).join(', ')}`);
    process.exitCode = 1;
  }
}

main();
