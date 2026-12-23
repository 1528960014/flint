// Build provenance for Windows cross-packaging. This guards against staging a
// stale or unbranded binary; it is not a signature or a substitute for testing
// the final artifacts with verify-daemon.mjs on Windows.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { productBuildEnvironment } from '../../../scripts/product-customization/projections.mjs';
import { resolveProductDefinition } from '../../../scripts/product-customization/resolver.mjs';

export const windowsX64Target = 'x86_64-pc-windows-msvc';
const rootDir = resolve(import.meta.dirname, '../../..');
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

export function daemonProductEnv() {
  // Desktop storage identity, CLI executable name (same as native builds).
  const desktop = productBuildEnvironment(resolveProductDefinition({ rootDir, member: 'desktop' }));
  const cli = resolveProductDefinition({ rootDir, member: 'cli' });
  return { ...desktop, OPENBITFUN_PRODUCT_BINARY_NAME: cli.assembly.binaryName };
}

function receiptFor(binary, profile) {
  const product = daemonProductEnv();
  assert.equal(product.OPENBITFUN_PRODUCT_ID, 'flint', 'Windows daemon product mismatch');
  assert.equal(product.OPENBITFUN_DATA_NAMESPACE, 'flint', 'Windows daemon namespace mismatch');
  assert.equal(product.OPENBITFUN_HIDDEN_DATA_DIRECTORY, '.flint', 'Windows daemon home mismatch');
  assert.ok(['release', 'flint-release'].includes(profile), 'Expected a release profile');
  const sha256 = createHash('sha256').update(readFileSync(binary)).digest('hex');
  return { version, target: windowsX64Target, profile, product, sha256 };
}

export function writeWindowsBuildReceipt(binary, productEnv, profile) {
  const receipt = receiptFor(binary, profile);
  assert.deepEqual(productEnv, receipt.product, 'Unexpected daemon Cargo product environment');
  const dest = `${binary}.flint-build.json`;
  const temp = `${dest}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(receipt) + '\n', { flag: 'wx' });
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function verifyWindowsBuildReceipt(source, staged, arch) {
  assert.equal(arch, 'x64', 'Expected a Windows x64 package');
  try {
    const saved = JSON.parse(readFileSync(`${source}.flint-build.json`, 'utf8'));
    assert.deepEqual(saved, receiptFor(staged, saved.profile));
  } catch (cause) {
    throw new Error('Missing or mismatched Flint Windows daemon receipt. Rebuild via node src/apps/electron/build-daemon.mjs --xwin.', { cause });
  }
  console.log('[stage-daemon] Verified Flint Windows build receipt against staged daemon.');
}
