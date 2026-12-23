import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { daemonProductEnv, verifyWindowsBuildReceipt, writeWindowsBuildReceipt } from '../../windows-daemon-build.mjs';

test('Windows sidecar uses Flint desktop storage and the Flint CLI name', () => {
  assert.deepEqual(daemonProductEnv(), {
    OPENBITFUN_PRODUCT_ID: 'flint', OPENBITFUN_DATA_NAMESPACE: 'flint',
    OPENBITFUN_HIDDEN_DATA_DIRECTORY: '.flint', OPENBITFUN_PRODUCT_BINARY_NAME: 'flint',
    OPENBITFUN_PRODUCT_DISPLAY_NAME: 'Flint',
  });
});

test('Windows cross-pack rejects missing, mismatched and stale daemon evidence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-build-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'source.exe');
  const dest = path.join(root, 'staged.exe');
  fs.writeFileSync(src, 'fixture');
  fs.copyFileSync(src, dest);
  const verify = () => verifyWindowsBuildReceipt(src, dest, 'x64');
  assert.throws(verify, /receipt/);
  const env = daemonProductEnv();
  assert.throws(() => writeWindowsBuildReceipt(src, { ...env, OPENBITFUN_PRODUCT_ID: 'openbitfun' }, 'release'), /environment/);
  assert.throws(() => writeWindowsBuildReceipt(src, env, 'debug'), /release profile/);
  writeWindowsBuildReceipt(src, env, 'release');
  verify();
  assert.throws(() => verifyWindowsBuildReceipt(src, dest, 'arm64'), /x64/);
  const file = src + '.flint-build.json';
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const patch of [{ version: 'old' }, { product: {} }, { target: 'foreign' }]) {
    fs.writeFileSync(file, JSON.stringify({ ...original, ...patch }));
    assert.throws(verify, /receipt/);
  }
  writeWindowsBuildReceipt(src, env, 'release');
  fs.writeFileSync(dest, 'substituted');
  assert.throws(verify, /receipt/);
});
