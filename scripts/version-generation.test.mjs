import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import vm from 'node:vm';
const root = path.resolve(import.meta.dirname, '..');
const expectedVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

for (const [buildEnv, isDev] of [['production', false], ['development', true]]) {
  test(`generates ${buildEnv} version metadata explicitly`, () => {
    const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), `openbitfun-version-${buildEnv}-`));
    try {
      const result = run(['--build-env', buildEnv, '--output-root', outputRoot], {
        OPENBITFUN_PRODUCT_DISPLAY_NAME: '',
      });
      assert.equal(result.status, 0, result.stderr);
      const generated = JSON.parse(
        fs.readFileSync(path.join(outputRoot, 'src/web-ui/public/version.json'), 'utf8')
      );
      assert.equal(generated.name, 'Flint');
      assert.equal(generated.version, expectedVersion);
      assert.equal(generated.buildEnv, buildEnv);
      assert.equal(generated.releaseChannel, 'stable');
      assert.equal(generated.isDev, isDev);
    } finally {
      fs.rmSync(outputRoot, { recursive: true, force: true });
    }
  });
}

test('records the immutable release channel in generated metadata', () => {
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-version-beta-'));
  const result = run(
    ['--build-env', 'production', '--output-root', outputRoot],
    { OPENBITFUN_RELEASE_CHANNEL: 'beta' },
  );
  assert.equal(result.status, 0, result.stderr);
  const generated = JSON.parse(
    fs.readFileSync(path.join(outputRoot, 'src/web-ui/public/version.json'), 'utf8')
  );
  assert.equal(generated.releaseChannel, 'beta');
});

test('publishes the branded name to both the document title and frontend metadata', () => {
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-version-product-'));
  try {
    const result = run(['--build-env', 'production', '--output-root', outputRoot], {
      OPENBITFUN_PRODUCT_DISPLAY_NAME: 'Flint',
    });
    assert.equal(result.status, 0, result.stderr);
    const html = fs.readFileSync(path.join(outputRoot, 'src/web-ui/src/generated/version-injection.html'), 'utf8');
    const context = { document: { title: 'OpenBitFun' }, window: {} };
    vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/u)[1], context);
    assert.equal(context.document.title, 'Flint');
    assert.equal(context.window.__VERSION_INFO__.name, 'Flint');
  } finally {
    fs.rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('fails instead of reusing stale metadata when build environment is missing', () => {
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-version-missing-'));
  try {
    const result = run(['--output-root', outputRoot]);
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /Expected --build-env/);
  } finally {
    fs.rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('ensureFreshVersionFiles generates missing files, reuses fresh metadata, and refreshes stale version', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { ensureFreshVersionFiles } = req('./generate-version.cjs');
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-version-fresh-'));
  try {
    const first = ensureFreshVersionFiles('production', outputRoot, { repoRoot: root, maxAgeMs: 60_000 });
    assert.equal(first.version, expectedVersion);
    assert.equal(fs.existsSync(path.join(outputRoot, 'src/web-ui/src/generated/version.ts')), true);
    assert.equal(fs.existsSync(path.join(outputRoot, 'src/web-ui/src/generated/version-injection.html')), true);
    assert.equal(fs.existsSync(path.join(outputRoot, 'src/web-ui/public/version.json')), true);

    const second = ensureFreshVersionFiles('production', outputRoot, { repoRoot: root, maxAgeMs: 60_000 });
    assert.equal(second.buildTimestamp, first.buildTimestamp);

    // Simulate stale metadata left behind from an older version (e.g. 1.0.12)
    const stalePath = path.join(outputRoot, 'src/web-ui/public/version.json');
    fs.writeFileSync(stalePath, JSON.stringify({ ...first, version: '0.9.0' }, null, 2), 'utf8');

    const refreshed = ensureFreshVersionFiles('production', outputRoot, { repoRoot: root, maxAgeMs: 60_000 });
    assert.equal(refreshed.version, expectedVersion);
    const writtenJson = JSON.parse(fs.readFileSync(stalePath, 'utf8'));
    assert.equal(writtenJson.version, expectedVersion);
  } finally {
    fs.rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('verify-release-version-sync enforces Electron shell package.json alignment', () => {
  const result = spawnSync(process.execPath, ['scripts/verify-release-version-sync.mjs'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-version-sync-'));
  try {
    const write = (rel, content) => {
      const target = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    };
    write('package.json', JSON.stringify({ version: '1.2.1' }, null, 2));
    write('Cargo.toml', '[workspace.package]\nversion = "1.2.1" # x-release-please-version\n');
    write('OpenBitFun-Installer/package.json', JSON.stringify({ version: '1.2.1' }, null, 2));
    write('OpenBitFun-Installer/src-tauri/Cargo.toml', '[package]\nversion = "1.2.1"\n');
    write('src/web-ui/package.json', JSON.stringify({ version: '1.2.1' }, null, 2));
    write('src/apps/electron/package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('src/crates/services/page-function-runtime/Cargo.toml', '[package]\nversion = "1.2.1"\n');
    write('.release-please-manifest.json', JSON.stringify({ '.': '1.2.1' }, null, 2));

    const mismatch = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/verify-release-version-sync.mjs'), '--version', '1.2.1'],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    assert.notEqual(mismatch.status, 0, 'stale Electron package.json version must fail');
    assert.match(mismatch.stderr, /src\/apps\/electron\/package\.json/);

    write('src/apps/electron/package.json', JSON.stringify({ version: '1.2.1' }, null, 2));
    const aligned = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/verify-release-version-sync.mjs'), '--version', '1.2.1'],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    assert.equal(aligned.status, 0, aligned.stderr);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('set-build-version updates Electron package.json and release-please manifest together', async () => {
  const { setBuildVersion } = await import('./set-build-version.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-set-version-'));
  try {
    const write = (rel, content) => {
      const target = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    };
    write('package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('Cargo.toml', '[workspace.package]\nversion = "1.2.0" # x-release-please-version\n');
    write('OpenBitFun-Installer/package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('OpenBitFun-Installer/src-tauri/Cargo.toml', '[package]\nversion = "1.2.0"\n');
    write('src/web-ui/package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('src/apps/electron/package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('src/crates/services/page-function-runtime/Cargo.toml', '[package]\nversion = "1.2.0"\n');
    write('.release-please-manifest.json', JSON.stringify({ '.': '1.2.0' }, null, 2));

    setBuildVersion(tmpDir, '1.2.1');

    const verify = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/verify-release-version-sync.mjs'), '--version', '1.2.1'],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    assert.equal(verify.status, 0, verify.stderr);
    const electronPkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'src/apps/electron/package.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, '.release-please-manifest.json'), 'utf8'));
    assert.equal(electronPkg.version, '1.2.1');
    assert.equal(manifest['.'], '1.2.1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('set-build-version --skip-cargo-lock updates all eight files without touching Cargo.lock', async () => {
  const { setBuildVersion } = await import('./set-build-version.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-skip-cargo-lock-'));
  const cargoShimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-cargo-shim-'));
  const cargoMarker = path.join(tmpDir, 'cargo-was-called');
  const previousPath = process.env.PATH;
  try {
    const write = (rel, content) => {
      const target = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    };
    for (const rel of [
      'package.json',
      'OpenBitFun-Installer/package.json',
      'src/web-ui/package.json',
      'src/apps/electron/package.json',
    ]) {
      write(rel, JSON.stringify({ version: '1.2.0' }, null, 2));
    }
    write('Cargo.toml', '[workspace.package]\nversion = "1.2.0" # x-release-please-version\n');
    write('OpenBitFun-Installer/src-tauri/Cargo.toml', '[package]\nversion = "1.2.0"\n');
    write('src/crates/services/page-function-runtime/Cargo.toml', '[package]\nversion = "1.2.0"\n');
    write('.release-please-manifest.json', JSON.stringify({ '.': '1.2.0' }, null, 2));
    write('Cargo.lock', 'sentinel-lock\n');

    if (process.platform !== 'win32') {
      // A cargo shim that would loudly leave a marker behind if it were ever
      // invoked: --skip-cargo-lock must never spawn it.
      const shim = path.join(cargoShimDir, 'cargo');
      fs.writeFileSync(shim, '#!/bin/sh\ntouch "$CARGO_SHIM_MARKER"\nexit 0\n', { mode: 0o755 });
      process.env.PATH = `${cargoShimDir}${path.delimiter}${previousPath ?? ''}`;
      process.env.CARGO_SHIM_MARKER = cargoMarker;
    }

    const result = setBuildVersion(tmpDir, '1.2.1', { skipCargoLock: true });
    assert.deepEqual(result, { cargoLock: 'skipped' });

    for (const rel of [
      'package.json',
      'OpenBitFun-Installer/package.json',
      'src/web-ui/package.json',
      'src/apps/electron/package.json',
    ]) {
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, rel), 'utf8')).version, '1.2.1', rel);
    }
    assert.equal(
      fs.readFileSync(path.join(tmpDir, '.release-please-manifest.json'), 'utf8').includes('"1.2.1"'),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(tmpDir, 'Cargo.toml'), 'utf8').includes('version = "1.2.1" # x-release-please-version'),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(tmpDir, 'OpenBitFun-Installer/src-tauri/Cargo.toml'), 'utf8').includes('version = "1.2.1"'),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(tmpDir, 'src/crates/services/page-function-runtime/Cargo.toml'), 'utf8').includes('version = "1.2.1"'),
      true,
    );
    assert.equal(fs.readFileSync(path.join(tmpDir, 'Cargo.lock'), 'utf8'), 'sentinel-lock\n');
    if (process.platform !== 'win32') {
      assert.equal(fs.existsSync(cargoMarker), false, 'cargo must not be invoked with --skip-cargo-lock');
    }
  } finally {
    process.env.PATH = previousPath;
    delete process.env.CARGO_SHIM_MARKER;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(cargoShimDir, { recursive: true, force: true });
  }
});

test('set-build-version default mode still refreshes Cargo.lock through local cargo', { skip: process.platform === 'win32' }, async () => {
  const { setBuildVersion } = await import('./set-build-version.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-default-cargo-'));
  const cargoShimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-cargo-shim-'));
  const cargoMarker = path.join(tmpDir, 'cargo-was-called');
  const previousPath = process.env.PATH;
  try {
    const write = (rel, content) => {
      const target = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    };
    write('package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('Cargo.toml', '[workspace.package]\nversion = "1.2.0" # x-release-please-version\n');
    write('OpenBitFun-Installer/package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('OpenBitFun-Installer/src-tauri/Cargo.toml', '[package]\nversion = "1.2.0"\n');
    write('src/web-ui/package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('src/apps/electron/package.json', JSON.stringify({ version: '1.2.0' }, null, 2));
    write('src/crates/services/page-function-runtime/Cargo.toml', '[package]\nversion = "1.2.0"\n');
    write('Cargo.lock', 'stale-lock\n');

    const shim = path.join(cargoShimDir, 'cargo');
    fs.writeFileSync(shim, '#!/bin/sh\ntouch "$CARGO_SHIM_MARKER"\nexit 0\n', { mode: 0o755 });
    process.env.PATH = `${cargoShimDir}${path.delimiter}${previousPath ?? ''}`;
    process.env.CARGO_SHIM_MARKER = cargoMarker;

    const result = setBuildVersion(tmpDir, '1.2.1');
    assert.deepEqual(result, { cargoLock: 'local' });
    assert.equal(fs.existsSync(cargoMarker), true, 'default mode must still run cargo update --workspace');
  } finally {
    process.env.PATH = previousPath;
    delete process.env.CARGO_SHIM_MARKER;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(cargoShimDir, { recursive: true, force: true });
  }
});

test('set-build-version CLI rejects conflicting lock modes, unknown flags, and missing version', () => {
  const script = path.join(root, 'scripts/set-build-version.mjs');
  const both = spawnSync(
    process.execPath,
    [script, '--version', '1.2.1', '--skip-cargo-lock', '--remote-cargo-lock', 'gpu05'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /mutually exclusive/);

  const unknown = spawnSync(process.execPath, [script, '--version', '1.2.1', '--cargo-lock-remote'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown option/);

  const missing = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Missing required --version argument/);

  const help = spawnSync(process.execPath, [script, '--help'], { cwd: root, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--remote-cargo-lock <host>/);
});

test('syncCargoLockRemote ships manifests over ssh, runs offline cargo remotely, and pulls the lock back', async () => {
  const { syncCargoLockRemote } = await import('./set-build-version.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-remote-lock-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'Cargo.lock'), 'old-lock\n', 'utf8');
    const commands = [];
    const result = syncCargoLockRemote(
      tmpDir,
      { host: 'gpu05', remoteWorkdir: '/dev/shm/flint-wave5-work' },
      {
        run: (command) => {
          commands.push(command);
          if (command.includes('cat ')) {
            return { status: 0, stdout: 'refreshed-lock\n', stderr: '' };
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(commands.length, 3);
    const [push, update, pull] = commands;
    assert.equal(
      push.includes(
        'tar -czf - Cargo.toml OpenBitFun-Installer/src-tauri/Cargo.toml src/crates/services/page-function-runtime/Cargo.toml Cargo.lock',
      ),
      true,
      push,
    );
    assert.equal(push.includes('| ssh "gpu05"'), true, push);
    assert.equal(push.includes("mkdir -p '/dev/shm/flint-wave5-work'"), true, push);
    assert.equal(push.includes("tar -xzf - -C '/dev/shm/flint-wave5-work'"), true, push);
    assert.equal(update.includes("cd '/dev/shm/flint-wave5-work'"), true, update);
    assert.equal(update.includes('RUSTUP_HOME=/var/lib/data/flint-builder/rustup'), true, update);
    assert.equal(update.includes('CARGO_HOME=/var/lib/data/flint-builder/cargo'), true, update);
    assert.equal(
      update.includes('/var/lib/data/flint-builder/cargo/bin/cargo update --workspace --offline'),
      true,
      update,
    );
    assert.equal(update.includes('ssh "gpu05"'), true, update);
    assert.equal(pull.includes("cat '/dev/shm/flint-wave5-work/Cargo.lock'"), true, pull);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'Cargo.lock'), 'utf8'), 'refreshed-lock\n');
    assert.equal(result.lockBytes, Buffer.byteLength('refreshed-lock\n', 'utf8'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('syncCargoLockRemote fails loudly on missing lock, missing host, unsafe host, and remote failures', async () => {
  const { syncCargoLockRemote } = await import('./set-build-version.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-remote-lock-fail-'));
  try {
    const noopRun = () => ({ status: 0, stdout: '', stderr: '' });
    assert.throws(
      () => syncCargoLockRemote(tmpDir, { host: 'gpu05' }, { run: noopRun }),
      /Cargo\.lock was not found/,
    );
    fs.writeFileSync(path.join(tmpDir, 'Cargo.lock'), 'lock\n', 'utf8');
    assert.throws(() => syncCargoLockRemote(tmpDir, {}, { run: noopRun }), /requires an ssh host/);
    assert.throws(
      () => syncCargoLockRemote(tmpDir, { host: 'gpu05; rm -rf /' }, { run: noopRun }),
      /Unsafe ssh host/,
    );
    assert.throws(
      () => syncCargoLockRemote(tmpDir, { host: 'gpu05' }, { run: () => ({ status: 255, stdout: '', stderr: 'ssh: connect failed' }) }),
      /Pushing manifests to gpu05 failed/,
    );
    let stage = 0;
    assert.throws(
      () =>
        syncCargoLockRemote(tmpDir, { host: 'gpu05' }, {
          run: () => {
            stage += 1;
            return stage === 2
              ? { status: 1, stdout: '', stderr: 'resolver error' }
              : { status: 0, stdout: '', stderr: '' };
          },
        }),
      /Remote cargo update --workspace --offline failed/,
    );
    assert.throws(
      () => syncCargoLockRemote(tmpDir, { host: 'gpu05' }, { run: noopRun }),
      /empty Cargo\.lock/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseBuildVersionArgs shares one strict parser with the release CLI', async () => {
  const { parseBuildVersionArgs } = await import('./set-build-version.mjs');
  const parsed = parseBuildVersionArgs([
    '--version',
    '1.2.1',
    '--remote-cargo-lock',
    'gpu05',
    '--remote-workdir',
    '/dev/shm/x',
  ]);
  assert.deepEqual(parsed, {
    version: '1.2.1',
    skipCargoLock: false,
    remoteCargoLock: 'gpu05',
    remoteWorkdir: '/dev/shm/x',
    help: false,
  });
  assert.equal(parseBuildVersionArgs(['--version', '1.2.1', '--skip-cargo-lock']).skipCargoLock, true);
  assert.throws(
    () => parseBuildVersionArgs(['--version', '1.2.1', '--skip-cargo-lock', '--remote-cargo-lock', 'gpu05']),
    /mutually exclusive/,
  );
  assert.throws(
    () => parseBuildVersionArgs(['--version', '1.2.1', '--remote-workdir', '/dev/shm/x']),
    /--remote-workdir requires --remote-cargo-lock/,
  );
  assert.throws(() => parseBuildVersionArgs(['--bogus']), /Unknown option/);
  assert.throws(() => parseBuildVersionArgs(['stray']), /Unexpected positional argument/);
  assert.throws(() => parseBuildVersionArgs(['--version']), /Missing value/);
});

function run(args, extraEnv = {}) {
  return spawnSync(process.execPath, ['scripts/generate-version.cjs', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}
