#!/usr/bin/env node
import { readFileSync } from 'fs';

const args = parseArgs(process.argv.slice(2));
// Native mobile releases are owned by openBitFun/OpenBitFun-Mobile.
const expected = args.version || readJsonVersion('package.json');
const versions = new Map([
  ['package.json', readJsonVersion('package.json')],
  ['Cargo.toml', readTomlVersion('Cargo.toml', /version = "([^"]+)" # x-release-please-version/)],
  ['OpenBitFun-Installer/package.json', readJsonVersion('OpenBitFun-Installer/package.json')],
  ['OpenBitFun-Installer/src-tauri/Cargo.toml', readTomlVersion('OpenBitFun-Installer/src-tauri/Cargo.toml', /^version = "([^"]+)"/m)],
  ['src/web-ui/package.json', readJsonVersion('src/web-ui/package.json')],
  ['src/apps/electron/package.json', readJsonVersion('src/apps/electron/package.json')],
  ['src/crates/services/page-function-runtime/Cargo.toml', readTomlVersion('src/crates/services/page-function-runtime/Cargo.toml', /^version = "([^"]+)"/m)],
]);

if (!expected.includes('-')) {
  const releasePleaseManifest = JSON.parse(readFileSync('.release-please-manifest.json', 'utf8'));
  versions.set('.release-please-manifest.json', releasePleaseManifest['.']);
}

const mismatches = [...versions].filter(([, version]) => version !== expected);
for (const [file, version] of mismatches) {
  console.error(`[release-version] ${file}: expected ${expected}, found ${version}`);
}
if (mismatches.length > 0) {
  process.exit(1);
}
console.log(`[release-version] OK: desktop ${expected}`);

function readJsonVersion(file) {
  return JSON.parse(readFileSync(file, 'utf8')).version;
}

function readTomlVersion(file, pattern) {
  return readTextVersion(file, pattern);
}

function readTextVersion(file, pattern) {
  const match = pattern.exec(readFileSync(file, 'utf8'));
  if (!match) throw new Error(`Version was not found in ${file}`);
  return match[1];
}

function parseArgs(rawArgs) {
  const parsed = {};
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (!arg.startsWith('--')) continue;
    parsed[arg.slice(2)] = rawArgs[i + 1];
    i += 1;
  }
  return parsed;
}
