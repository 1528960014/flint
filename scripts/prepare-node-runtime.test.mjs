import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildNodeDownloadUrls,
  ensureNodeRuntimeBinary,
  loadNodeRuntimeManifest,
  nodeRuntimeBinaryPath,
  resolveNodeRuntimeTarget,
  verifyFileIntegrity,
} from './prepare-node-runtime.mjs';

function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `flint-node-prep-${label}-`));
}

test('resolveNodeRuntimeTarget maps supported Win x64 and macOS arm64 targets and skips macOS x64', () => {
  assert.equal(resolveNodeRuntimeTarget({ target: 'x86_64-pc-windows-msvc' }), 'win32-x64');
  assert.equal(resolveNodeRuntimeTarget({ platform: 'win32', arch: 'x64' }), 'win32-x64');
  assert.equal(resolveNodeRuntimeTarget({ target: 'aarch64-apple-darwin' }), 'darwin-arm64');
  assert.equal(resolveNodeRuntimeTarget({ platform: 'darwin', arch: 'arm64' }), 'darwin-arm64');
  assert.equal(resolveNodeRuntimeTarget({ target: 'x86_64-apple-darwin' }), null);
  assert.equal(resolveNodeRuntimeTarget({ platform: 'darwin', arch: 'x64' }), null);
  assert.throws(() => resolveNodeRuntimeTarget({ target: 'linux-arm64' }), /Unsupported/);
});

test('VERSION.json pins a Node 22 LTS version with valid SHA-256 and sizes', () => {
  const manifest = loadNodeRuntimeManifest();
  assert.match(manifest.version, /^22\.\d+\.\d+$/);
  for (const key of ['win32-x64', 'darwin-arm64']) {
    const asset = manifest.assets[key];
    assert.ok(asset, `missing ${key}`);
    assert.match(asset.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(asset.size) && asset.size > 0);
    if (asset.archive) {
      assert.match(asset.extractedSha256, /^[a-f0-9]{64}$/);
      assert.ok(Number.isSafeInteger(asset.extractedSize) && asset.extractedSize > 0);
    }
  }
  assert.ok(nodeRuntimeBinaryPath({ target: 'x86_64-pc-windows-msvc' }).endsWith(path.join('win32-x64', 'node.exe')));
  assert.ok(nodeRuntimeBinaryPath({ target: 'aarch64-apple-darwin' }).endsWith(path.join('darwin-arm64', 'node')));
  assert.equal(nodeRuntimeBinaryPath({ target: 'x86_64-apple-darwin' }), null);
});

test('buildNodeDownloadUrls orders custom mirror, official source, and configured fallback mirrors without duplicates', () => {
  const manifest = {
    version: '22.24.0',
    officialBaseUrl: 'https://nodejs.org/dist',
    mirrorBaseUrls: ['https://npmmirror.com/mirrors/node', 'https://nodejs.org/dist'],
  };
  const urls = buildNodeDownloadUrls(manifest, { file: 'win-x64/node.exe' }, {
    FLINT_NODE_MIRROR: 'https://mirror.example.com/node/',
  });
  assert.deepEqual(urls, [
    'https://mirror.example.com/node/v22.24.0/win-x64/node.exe',
    'https://nodejs.org/dist/v22.24.0/win-x64/node.exe',
    'https://npmmirror.com/mirrors/node/v22.24.0/win-x64/node.exe',
  ]);
});

test('ensureNodeRuntimeBinary verifies SHA-256, falls back to mirror, and reuses local cache', (t) => {
  const dir = makeTempDir('win');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resourceDir = path.join(dir, 'resources-node');
  const cacheDir = path.join(dir, 'cache');
  const payload = Buffer.from('MZ-fake-node-binary-22');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const manifest = {
    version: '22.24.0',
    officialBaseUrl: 'https://official.example/dist',
    mirrorBaseUrls: ['https://mirror.example/node'],
    assets: {
      'win32-x64': {
        file: 'win-x64/node.exe',
        archive: false,
        binaryName: 'node.exe',
        sha256,
        size: payload.length,
      },
    },
  };

  const calls = [];
  const first = ensureNodeRuntimeBinary({
    target: 'x86_64-pc-windows-msvc',
    resourceDir,
    cacheDir,
    manifest,
    download(url, dest) {
      calls.push(url);
      if (url.includes('official.example')) {
        throw new Error('simulated official timeout');
      }
      fs.writeFileSync(dest, payload);
    },
  });
  assert.equal(first.status, 'downloaded');
  assert.deepEqual(calls, [
    'https://official.example/dist/v22.24.0/win-x64/node.exe',
    'https://mirror.example/node/v22.24.0/win-x64/node.exe',
  ]);
  assert.equal(verifyFileIntegrity(first.path, { sha256, size: payload.length }), true);

  const second = ensureNodeRuntimeBinary({
    target: 'x86_64-pc-windows-msvc',
    resourceDir,
    cacheDir,
    manifest,
    download() {
      throw new Error('should not download when staged binary matches SHA-256');
    },
  });
  assert.equal(second.status, 'cached');

  // 删除落位文件后应直接从缓存恢复，不重新下载
  fs.rmSync(first.path);
  const third = ensureNodeRuntimeBinary({
    target: 'x86_64-pc-windows-msvc',
    resourceDir,
    cacheDir,
    manifest,
    download() {
      throw new Error('should not download when cache matches SHA-256');
    },
  });
  assert.equal(third.status, 'staged-from-cache');
  assert.equal(verifyFileIntegrity(third.path, { sha256, size: payload.length }), true);
});

test('ensureNodeRuntimeBinary rejects corrupted downloads before writing cache or target', (t) => {
  const dir = makeTempDir('badsha');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resourceDir = path.join(dir, 'resources-node');
  const cacheDir = path.join(dir, 'cache');
  const expected = Buffer.from('good-node');
  const manifest = {
    version: '22.24.0',
    officialBaseUrl: 'https://official.example/dist',
    mirrorBaseUrls: [],
    assets: {
      'win32-x64': {
        file: 'win-x64/node.exe',
        archive: false,
        binaryName: 'node.exe',
        sha256: createHash('sha256').update(expected).digest('hex'),
        size: expected.length,
      },
    },
  };

  assert.throws(
    () =>
      ensureNodeRuntimeBinary({
        target: 'x86_64-pc-windows-msvc',
        resourceDir,
        cacheDir,
        manifest,
        download(_url, dest) {
          fs.writeFileSync(dest, Buffer.from('tampered!'));
        },
      }),
    /SHA-256 or size mismatch/,
  );
  assert.equal(fs.existsSync(path.join(resourceDir, 'win32-x64', 'node.exe')), false);
});

test('ensureNodeRuntimeBinary skips darwin-x64 and verifies extracted darwin-arm64 binary integrity', (t) => {
  const skipped = ensureNodeRuntimeBinary({ target: 'x86_64-apple-darwin' });
  assert.equal(skipped.status, 'skipped');

  const dir = makeTempDir('mac');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resourceDir = path.join(dir, 'resources-node');
  const cacheDir = path.join(dir, 'cache');
  const archiveBytes = Buffer.from('fake-tar-xz-bytes');
  const extractedBytes = Buffer.from('fake-macho-arm64-node');
  const extractedSha = createHash('sha256').update(extractedBytes).digest('hex');
  const manifest = {
    version: '22.24.0',
    officialBaseUrl: 'https://official.example/dist',
    mirrorBaseUrls: [],
    assets: {
      'darwin-arm64': {
        file: 'node-v22.24.0-darwin-arm64.tar.xz',
        archive: true,
        archiveEntry: 'node-v22.24.0-darwin-arm64/bin/node',
        binaryName: 'node',
        sha256: createHash('sha256').update(archiveBytes).digest('hex'),
        size: archiveBytes.length,
        extractedSha256: extractedSha,
        extractedSize: extractedBytes.length,
      },
    },
  };

  let extracted = 0;
  const first = ensureNodeRuntimeBinary({
    target: 'aarch64-apple-darwin',
    resourceDir,
    cacheDir,
    manifest,
    download(_url, dest) {
      fs.writeFileSync(dest, archiveBytes);
    },
    extract(_archive, entry, dest) {
      assert.equal(entry, 'node-v22.24.0-darwin-arm64/bin/node');
      extracted += 1;
      fs.writeFileSync(dest, extractedBytes);
    },
  });
  assert.equal(first.status, 'downloaded');
  assert.equal(extracted, 1);

  const second = ensureNodeRuntimeBinary({
    target: 'aarch64-apple-darwin',
    resourceDir,
    cacheDir,
    manifest,
    download() {
      throw new Error('should reuse staged mac binary');
    },
    extract() {
      throw new Error('should reuse staged mac binary');
    },
  });
  assert.equal(second.status, 'cached');

  // 保留正确 .version 标记但篡改解压二进制后，必须拒绝缓存命中并重新提取校验
  fs.writeFileSync(first.path, Buffer.from('tampered-mac-node'));
  const repaired = ensureNodeRuntimeBinary({
    target: 'aarch64-apple-darwin',
    resourceDir,
    cacheDir,
    manifest,
    download() {
      throw new Error('should reuse verified archive cache');
    },
    extract(_archive, _entry, dest) {
      extracted += 1;
      fs.writeFileSync(dest, extractedBytes);
    },
  });
  assert.equal(repaired.status, 'staged-from-cache');
  assert.equal(extracted, 2);

  // 解压内容校验失败时必须在 rename 前抛错并保留原目标文件不受污染
  const goodKeep = Buffer.from('kept-existing');
  fs.writeFileSync(first.path, goodKeep);
  assert.throws(
    () =>
      ensureNodeRuntimeBinary({
        target: 'aarch64-apple-darwin',
        resourceDir,
        cacheDir,
        manifest,
        download() {
          throw new Error('should reuse verified archive cache');
        },
        extract(_archive, _entry, dest) {
          fs.writeFileSync(dest, Buffer.from('bad-extracted-bytes'));
        },
      }),
    /SHA-256 or size mismatch/,
  );
  assert.deepEqual(fs.readFileSync(first.path), goodKeep);
});

test('getNodeRuntimeAsset rejects archived targets missing or having malformed extractedSize/extractedSha256', async () => {
  const { getNodeRuntimeAsset } = await import('./prepare-node-runtime.mjs');
  const base = {
    file: 'node-v22.24.0-darwin-arm64.tar.xz',
    archive: true,
    archiveEntry: 'node-v22.24.0-darwin-arm64/bin/node',
    binaryName: 'node',
    sha256: 'a'.repeat(64),
    size: 123,
  };
  assert.throws(
    () => getNodeRuntimeAsset({ assets: { 'darwin-arm64': { ...base } } }, 'darwin-arm64'),
    /extractedSize\/extractedSha256/,
  );
  assert.throws(
    () => getNodeRuntimeAsset({ assets: { 'darwin-arm64': { ...base, extractedSize: -1, extractedSha256: 'b'.repeat(64) } } }, 'darwin-arm64'),
    /extractedSize\/extractedSha256/,
  );
  assert.throws(
    () => getNodeRuntimeAsset({ assets: { 'darwin-arm64': { ...base, extractedSize: 42, extractedSha256: 'not-a-sha' } } }, 'darwin-arm64'),
    /extractedSize\/extractedSha256/,
  );
});
