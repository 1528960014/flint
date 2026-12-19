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

function run(args, extraEnv = {}) {
  return spawnSync(process.execPath, ['scripts/generate-version.cjs', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}
