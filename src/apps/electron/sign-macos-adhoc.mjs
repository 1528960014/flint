#!/usr/bin/env node
/**
 * electron-builder `afterSign` hook for macOS preview builds.
 *
 * When Apple Developer ID signing is skipped (`CSC_IDENTITY_AUTO_DISCOVERY=false`
 * and no `CSC_NAME` / `CSC_LINK` certificate is configured), `electron-builder`
 * mutates Info.plist, renames the main executable, and injects `flint-daemon`
 * + `flashgrep` without writing a fresh bundle signature. On Apple Silicon
 * (M1/M2/M3/M4), macOS refuses to launch or SIGKILLs any `.app` bundle with a
 * missing or invalidated signature — even after clearing quarantine xattrs.
 *
 * This hook applies a clean bottom-up ad-hoc signature (`codesign --force --sign -`)
 * across all nested binaries, frameworks, helpers, and the outer `.app` bundle
 * before electron-builder packages the `.dmg` and `.zip`, then runs
 * `codesign --verify --deep --strict` to guarantee the bundle is launchable.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function hasDeveloperSigningConfigured(env = process.env) {
  return Boolean(
    env.OPENBITFUN_APPLE_SIGNING_CONFIGURED === 'true' ||
      env.CSC_NAME?.trim() ||
      env.CSC_LINK?.trim(),
  );
}

function isMachOBinary(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(4);
      const bytesRead = fs.readSync(fd, header, 0, 4, 0);
      if (bytesRead < 4) return false;
      const magic = header.readUInt32BE(0);
      // Mach-O 32/64 little/big endian + Universal FAT magic numbers
      return (
        magic === 0xfeedface ||
        magic === 0xcefaedfe ||
        magic === 0xfeedfacf ||
        magic === 0xcffaedfe ||
        magic === 0xcafebabe ||
        magic === 0xbebafeca ||
        magic === 0xcafebabf ||
        magic === 0xbfbafeca
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function collectNestedSignTargets(appBundlePath) {
  const binaries = [];
  const frameworks = [];
  const helperApps = [];

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '_CodeSignature') continue;
        walk(fullPath);
        if (entry.name.endsWith('.framework')) {
          frameworks.push(fullPath);
        } else if (entry.name.endsWith('.app')) {
          helperApps.push(fullPath);
        }
      } else if (entry.isFile()) {
        if (
          entry.name.endsWith('.dylib') ||
          entry.name.endsWith('.so') ||
          entry.name.endsWith('.node') ||
          isMachOBinary(fullPath)
        ) {
          binaries.push(fullPath);
        }
      }
    }
  };

  walk(path.join(appBundlePath, 'Contents'));

  // Sort deepest paths first so inner components are signed before enclosing bundles.
  const byDepthDesc = (a, b) => b.split(path.sep).length - a.split(path.sep).length || a.localeCompare(b);
  binaries.sort(byDepthDesc);
  frameworks.sort(byDepthDesc);
  helperApps.sort(byDepthDesc);

  return { binaries, frameworks, helperApps };
}

function runCodesign(args) {
  execFileSync('/usr/bin/codesign', args, { stdio: 'inherit' });
}

export function resolvePackagedMacAppPath(appOutDir, productFilename) {
  const candidates = [
    productFilename ? path.join(appOutDir, `${productFilename}.app`) : null,
    path.join(appOutDir, 'Flint.app'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  const fallback = fs
    .readdirSync(appOutDir, { withFileTypes: true })
    .find((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
  return fallback ? path.join(appOutDir, fallback.name) : null;
}

export function ensureMacosAdhocSignature({
  appOutDir,
  productFilename,
  env = process.env,
}) {
  if (process.platform !== 'darwin') {
    return;
  }

  const appPath = resolvePackagedMacAppPath(appOutDir, productFilename);
  if (!appPath) {
    throw new Error(`[sign-macos-adhoc] Could not locate .app bundle under ${appOutDir}`);
  }

  if (hasDeveloperSigningConfigured(env)) {
    console.log(`[sign-macos-adhoc] Developer ID signing configured; skipping ad-hoc signing for ${appPath}.`);
    return;
  }

  console.log(`[sign-macos-adhoc] Applying bottom-up ad-hoc signature to ${appPath}...`);
  const { binaries, frameworks, helperApps } = collectNestedSignTargets(appPath);

  for (const target of [...binaries, ...frameworks, ...helperApps]) {
    runCodesign(['--force', '--sign', '-', target]);
  }
  runCodesign(['--force', '--sign', '-', appPath]);

  console.log(`[sign-macos-adhoc] Verifying deep strict ad-hoc signature for ${appPath}...`);
  runCodesign(['--verify', '--deep', '--strict', '--verbose=2', appPath]);
}

export default async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') {
    return;
  }

  const productFilename = context.packager?.appInfo?.productFilename;
  const appPath = resolvePackagedMacAppPath(context.appOutDir, productFilename);
  if (!appPath) {
    throw new Error(`[sign-macos-adhoc] Could not locate .app bundle under ${context.appOutDir}`);
  }

  if (hasDeveloperSigningConfigured(process.env)) {
    console.log(`[sign-macos-adhoc] Developer ID signing active; verifying ${appPath}...`);
    runCodesign(['--verify', '--deep', '--strict', '--verbose=2', appPath]);
    return;
  }

  ensureMacosAdhocSignature({
    appOutDir: context.appOutDir,
    productFilename,
  });
}
