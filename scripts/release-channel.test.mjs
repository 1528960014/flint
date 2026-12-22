import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compareReleaseVersions,
  resolveReleaseChannel,
  validateReleaseVersion,
} from './release-channel.mjs';
import { setBuildVersion } from './set-build-version.mjs';
import { decodeMinisignPublicKey } from './write-minisign-public-key.mjs';

const RAW_PUBLIC_KEY = `untrusted comment: minisign public key E3E0874CEC1C22C3
RWTDIhzsTIfg41w2Gwiei0zNDKaLYm9dQVpEWNQ/Ulpyt2mbS2JE1U2M`;

test('prerelease channels use their own distribution tags', () => {
  const beta = resolveReleaseChannel('beta');
  const nightly = resolveReleaseChannel('nightly');
  assert.equal(beta.githubChannelTag, 'channel-v1-beta');
  assert.equal(nightly.githubChannelTag, 'nightly');
});

test('channel promotion follows SemVer including beta precedence', () => {
  assert.equal(compareReleaseVersions('1.0.0-beta.2', '1.0.0-beta.1'), 1);
  assert.equal(compareReleaseVersions('1.0.0-beta', '0.2.19'), 1);
  assert.equal(compareReleaseVersions('1.0.0-beta', '1.0.0-beta.4'), -1);
  assert.equal(compareReleaseVersions('1.0.0', '1.0.0-beta'), 1);
  assert.equal(compareReleaseVersions('1.0.0-beta', '1.0.0-beta'), 0);
  assert.equal(compareReleaseVersions('1.0.0', '1.0.0-beta.9'), 1);
  assert.equal(compareReleaseVersions('1.0.1-beta.1', '1.0.0'), 1);
  assert.equal(compareReleaseVersions('1.0.0', '1.0.1-beta.1'), -1);
  assert.equal(compareReleaseVersions('1.0.0-beta.2', '1.0.0-beta.2'), 0);
});

test('release versions must match their channel', () => {
  assert.equal(validateReleaseVersion('stable', '1.0.0'), '1.0.0');
  assert.equal(validateReleaseVersion('stable', '1.0.0-beta'), '1.0.0-beta');
  assert.throws(() => validateReleaseVersion('beta', '1.0.0-beta'));
  assert.throws(() => validateReleaseVersion('stable', '1.1.0-beta'));
  assert.equal(validateReleaseVersion('beta', '1.0.0-beta.1'), '1.0.0-beta.1');
  assert.throws(() => validateReleaseVersion('stable', '1.0.0-beta.1'));
  assert.throws(() => validateReleaseVersion('beta', '1.0.0'));
  assert.throws(() => validateReleaseVersion('beta', '1.0.0-beta.0'));
  assert.throws(() => validateReleaseVersion('stable', '0.2.19'));
  assert.equal(
    validateReleaseVersion('nightly', '1.0.0-nightly.20260811'),
    '1.0.0-nightly.20260811',
  );
});

test('release public key export accepts raw and legacy base64 values', () => {
  const expected = `${RAW_PUBLIC_KEY}\n`;
  assert.equal(decodeMinisignPublicKey(RAW_PUBLIC_KEY), expected);
  assert.equal(
    decodeMinisignPublicKey(Buffer.from(expected).toString('base64')),
    expected,
  );
  assert.throws(() => decodeMinisignPublicKey('not-a-key'));
});

test('build version projection and verification work without npm workspace lockfiles', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'openbitfun-build-version-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const version = '1.1.0-beta.2';
  const pageRuntime = 'src/crates/services/page-function-runtime';
  const jsonFiles = [
    'package.json',
    'OpenBitFun-Installer/package.json',
    'src/web-ui/package.json',
    'src/apps/electron/package.json',
  ];
  for (const relative of jsonFiles) {
    writeFixture(root, relative, JSON.stringify({ version: '1.0.0' }));
  }
  writeFixture(root, '.release-please-manifest.json', JSON.stringify({ '.': '1.0.0' }));
  writeFixture(
    root,
    'Cargo.toml',
    `[workspace]
members = ["inherited", "${pageRuntime}"]
exclude = ["OpenBitFun-Installer/src-tauri"]
resolver = "2"

[workspace.package]
version = "1.0.0" # x-release-please-version
`,
  );
  writeFixture(
    root,
    'inherited/Cargo.toml',
    `[package]
name = "build-version-fixture"
version.workspace = true
edition = "2021"
`,
  );
  writeFixture(root, 'inherited/src/lib.rs', 'pub fn fixture() {}\n');
  writeFixture(root, 'OpenBitFun-Installer/src-tauri/Cargo.toml', 'version = "1.0.0"\n');
  writeFixture(
    root,
    `${pageRuntime}/Cargo.toml`,
    `[package]
name = "page-function-runtime-fixture"
version = "1.0.0"
edition = "2021"
`,
  );
  writeFixture(root, `${pageRuntime}/src/lib.rs`, 'pub fn fixture() {}\n');
  const initialLock = spawnSync('cargo', ['generate-lockfile', '--offline'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(initialLock.status, 0, initialLock.stderr);

  setBuildVersion(root, version);

  for (const relative of jsonFiles) {
    const data = JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
    assert.equal(data.version, version, relative);
    const lock = path.join(path.dirname(relative), 'package-lock.json');
    assert.equal(existsSync(path.join(root, lock)), false, lock);
  }
  const verifyVersion = () => spawnSync(process.execPath, [
    path.join(import.meta.dirname, 'verify-release-version-sync.mjs'),
    '--version', version,
  ], { cwd: root, encoding: 'utf8', windowsHide: true });
  const versionCheck = verifyVersion();
  assert.equal(versionCheck.status, 0, versionCheck.stderr);
  const cargoLock = readFileSync(path.join(root, 'Cargo.lock'), 'utf8');
  assert.match(cargoLock, /name = "build-version-fixture"\nversion = "1\.1\.0-beta\.2"/);
  assert.match(cargoLock, /name = "page-function-runtime-fixture"\nversion = "1\.1\.0-beta\.2"/);
  const lockedMetadata = spawnSync('cargo', ['metadata', '--locked', '--offline', '--format-version', '1'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(lockedMetadata.status, 0, lockedMetadata.stderr);

  writeFixture(root, 'OpenBitFun-Installer/src-tauri/Cargo.toml', 'version = "1.0.0"\n');
  const staleInstaller = verifyVersion();
  assert.equal(staleInstaller.status, 1);
  assert.match(staleInstaller.stderr, /OpenBitFun-Installer\/src-tauri\/Cargo\.toml: expected 1\.1\.0-beta\.2, found 1\.0\.0/);
});

function writeFixture(root, relative, content) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
