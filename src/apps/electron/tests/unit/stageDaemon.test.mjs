import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isUnpackedDirBuild, stageBundledNodeRuntime, verifyBundledNodeIntegrity } from '../../stage-daemon.mjs';

function makeTemp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `flint-stage-node-${label}-`));
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('stageBundledNodeRuntime verifies VERSION.json size and SHA-256 on the staged temp copy before rename', (t) => {
  const dir = makeTemp('win-ok');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = Buffer.from('MZ-pinned-node-22-binary');
  const hash = sha256(payload);
  const srcDir = path.join(dir, 'resources', 'node', 'win32-x64');
  fs.mkdirSync(srcDir, { recursive: true });
  const src = path.join(srcDir, 'node.exe');
  fs.writeFileSync(src, payload);
  const resourcesDir = path.join(dir, 'bundle', 'resources');
  const manifest = {
    version: '22.24.0',
    assets: {
      'win32-x64': {
        file: 'win-x64/node.exe',
        archive: false,
        binaryName: 'node.exe',
        sha256: hash,
        size: payload.length,
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'resources', 'node', 'VERSION.json'), JSON.stringify(manifest));

  const checked = verifyBundledNodeIntegrity(src, 'win32-x64', { repoRootDir: dir });
  assert.equal(checked.sha256, hash);
  assert.equal(checked.size, payload.length);

  const res = stageBundledNodeRuntime({
    resourcesDir,
    platform: 'win32',
    archName: 'x64',
    repoRootDir: dir,
    env: {},
  });
  assert.equal(res.status, 'staged');
  assert.equal(res.outPath, path.join(resourcesDir, 'node', 'node.exe'));
  assert.deepEqual(fs.readFileSync(res.outPath), payload);
});

test('stageBundledNodeRuntime rejects stale or tampered win32-x64 node.exe and leaves no bundle output', (t) => {
  const dir = makeTemp('win-tampered');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = Buffer.from('MZ-good-node-22');
  const bad = Buffer.from('MZ-evil-node-20');
  const srcDir = path.join(dir, 'resources', 'node', 'win32-x64');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'node.exe'), bad);
  const resourcesDir = path.join(dir, 'bundle', 'resources');
  const manifest = {
    version: '22.24.0',
    assets: {
      'win32-x64': {
        file: 'win-x64/node.exe',
        archive: false,
        binaryName: 'node.exe',
        sha256: sha256(good),
        size: good.length,
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'resources', 'node', 'VERSION.json'), JSON.stringify(manifest));

  assert.throws(
    () =>
      stageBundledNodeRuntime({
        resourcesDir,
        platform: 'win32',
        archName: 'x64',
        repoRootDir: dir,
        env: {},
      }),
    /SHA-256 mismatch/,
  );
  assert.equal(fs.existsSync(path.join(resourcesDir, 'node', 'node.exe')), false);

  fs.writeFileSync(path.join(srcDir, 'node.exe'), Buffer.from('short'));
  assert.throws(
    () =>
      stageBundledNodeRuntime({
        resourcesDir,
        platform: 'win32',
        archName: 'x64',
        repoRootDir: dir,
        env: {},
      }),
    /size mismatch/,
  );
});

test('stageBundledNodeRuntime requires marker AND extracted SHA-256/size for darwin-arm64 and warns on darwin-x64', (t) => {
  const dir = makeTemp('mac');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srcDir = path.join(dir, 'resources', 'node', 'darwin-arm64');
  fs.mkdirSync(srcDir, { recursive: true });
  const goodMacNode = Buffer.from('fake-arm64-macho-v22');
  const nodePath = path.join(srcDir, 'node');
  fs.writeFileSync(nodePath, goodMacNode);
  const resourcesDir = path.join(dir, 'bundle', 'resources');
  const archiveHash = sha256(Buffer.from('fake-archive'));
  const manifest = {
    version: '22.24.0',
    assets: {
      'darwin-arm64': {
        file: 'node-v22.24.0-darwin-arm64.tar.xz',
        archive: true,
        archiveEntry: 'node-v22.24.0-darwin-arm64/bin/node',
        binaryName: 'node',
        sha256: archiveHash,
        size: 12,
        extractedSha256: sha256(goodMacNode),
        extractedSize: goodMacNode.length,
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'resources', 'node', 'VERSION.json'), JSON.stringify(manifest));

  const stubVerifyArch = (binPath, opts) => {
    assert.equal(opts.expectedArch, 'arm64');
    assert.equal(fs.existsSync(binPath), true);
  };

  // 1) 缺少 .version 标记应拒绝
  assert.throws(
    () =>
      stageBundledNodeRuntime({
        resourcesDir,
        platform: 'darwin',
        archName: 'arm64',
        repoRootDir: dir,
        env: {},
        verifyArch: stubVerifyArch,
      }),
    /version marker mismatch/,
  );

  // 2) 标记正确但二进制被替换必须拒绝，且不得落位
  fs.writeFileSync(path.join(srcDir, '.version'), `22.24.0:${archiveHash}\n`);
  fs.writeFileSync(nodePath, Buffer.from('fake-arm64-macho-BAD'));
  assert.throws(
    () =>
      stageBundledNodeRuntime({
        resourcesDir,
        platform: 'darwin',
        archName: 'arm64',
        repoRootDir: dir,
        env: {},
        verifyArch: stubVerifyArch,
      }),
    /SHA-256 mismatch/,
  );
  assert.equal(fs.existsSync(path.join(resourcesDir, 'node', 'node')), false);

  // 3) 恢复合法二进制后通过，并在原生 macOS 也通过注入替身避免拿文本调 lipo
  fs.writeFileSync(nodePath, goodMacNode);
  const staged = stageBundledNodeRuntime({
    resourcesDir,
    platform: 'darwin',
    archName: 'arm64',
    repoRootDir: dir,
    env: {},
    verifyArch: stubVerifyArch,
  });
  assert.equal(staged.status, 'staged');
  assert.equal(staged.outPath, path.join(resourcesDir, 'node', 'node'));

  // 4) darwin-x64 跳过并输出明确告警
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const skipped = stageBundledNodeRuntime({
      resourcesDir,
      platform: 'darwin',
      archName: 'x64',
      repoRootDir: dir,
      env: {},
    });
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.reason, 'macos-x64-no-bundled-node');
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warnings.some(w => /macOS x64 packages do NOT bundle Node\.js 22\+/i.test(w)));
});

test('stageBundledNodeRuntime rejects missing binary on release builds even with FLINT_SKIP_BUNDLED_NODE=1', (t) => {
  const dir = makeTemp('missing');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resourcesDir = path.join(dir, 'bundle', 'resources');
  assert.throws(
    () =>
      stageBundledNodeRuntime({
        resourcesDir,
        platform: 'win32',
        archName: 'x64',
        repoRootDir: dir,
        env: { FLINT_SKIP_BUNDLED_NODE: '1' },
        unpacked: false,
      }),
    /Missing bundled Node\.js 22\+/,
  );
  const unpackedRes = stageBundledNodeRuntime({
    resourcesDir,
    platform: 'win32',
    archName: 'x64',
    repoRootDir: dir,
    env: {},
    unpacked: true,
  });
  assert.equal(unpackedRes.status, 'missing');
});

test('isUnpackedDirBuild recognizes both --dir flag and dir target without loosening release builds', () => {
  assert.equal(isUnpackedDirBuild(['node', 'electron-builder', '--mac', '--dir'], []), true);
  assert.equal(isUnpackedDirBuild(['node', 'electron-builder', '--mac', 'dir'], [{ name: 'dir' }]), true);
  assert.equal(isUnpackedDirBuild(['node', 'electron-builder', '--win', 'nsis'], [{ name: 'nsis' }]), false);
  assert.equal(isUnpackedDirBuild(['node', 'electron-builder', '--dir', '--win', 'nsis'], [{ name: 'dir' }, { name: 'nsis' }]), false);
});
