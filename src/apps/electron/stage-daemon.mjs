#!/usr/bin/env node
/**
 * Stages the compiled Rust `flint-daemon` from an explicit source or the
 * checkout's Cargo target. The CLI writes dist/bin; electron-builder writes
 * directly into the target bundle without consuming the development output.
 */
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDarwinArch, verifyDaemon, verifyDarwinBinaryArch } from './verify-daemon.mjs';
import { ensureMacosAdhocSignature } from './sign-macos-adhoc.mjs';
import { verifyWindowsBuildReceipt } from './windows-daemon-build.mjs';

const scriptPath = fs.realpathSync(fileURLToPath(import.meta.url));
const __dirname = path.dirname(scriptPath);
const repoRoot = path.resolve(__dirname, '..', '..', '..');

// electron-builder passes numeric Arch enum values in afterPack (builder-util):
// 0 = ia32, 1 = x64, 2 = armv7l, 3 = arm64, 4 = universal.
const BUILDER_ARCH_ENUM = Object.freeze({
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
});

const DARWIN_TARGET_TRIPLES = Object.freeze({
  arm64: 'aarch64-apple-darwin',
  aarch64: 'aarch64-apple-darwin',
  'aarch64-apple-darwin': 'aarch64-apple-darwin',
  x64: 'x86_64-apple-darwin',
  x86_64: 'x86_64-apple-darwin',
  'x86_64-apple-darwin': 'x86_64-apple-darwin',
});

export function resolveArchName(arch) {
  if (typeof arch === 'number') {
    return BUILDER_ARCH_ENUM[arch] ?? null;
  }
  if (typeof arch === 'string' && arch.trim()) {
    return arch.trim();
  }
  return null;
}

export function resolveDarwinTargetTriple(archOrTriple) {
  if (!archOrTriple) return null;
  const key = String(archOrTriple).trim().toLowerCase();
  return DARWIN_TARGET_TRIPLES[key] ?? null;
}

function readCliOption(argv, name) {
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      return argv[i + 1] ?? null;
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length) || null;
    }
  }
  return null;
}

/**
 * Determines whether staging should skip overwriting an existing `dist/bin`
 * daemon binary because it is already newer than the resolved Cargo candidate.
 * Explicit `FLINT_DAEMON_BIN` or `--force` always overrides this protection.
 */
export function shouldSkipStagingOverwrite({
  outPath,
  resolvedPath,
  hasExplicitBin = false,
  force = false,
}) {
  if (hasExplicitBin || force || !outPath || !fs.existsSync(outPath)) {
    return { skip: false };
  }
  const outMtimeMs = fs.statSync(outPath).mtimeMs;
  const sourceMtimeMs = fs.statSync(resolvedPath).mtimeMs;
  if (outMtimeMs > sourceMtimeMs) {
    return { skip: true, outMtimeMs, sourceMtimeMs };
  }
  return { skip: false, outMtimeMs, sourceMtimeMs };
}

export function runStageDaemon({
  argv = process.argv.slice(2),
  env = process.env,
  platform = process.platform,
  arch = null,
  rustTarget = null,
  profile = null,
  outDir = path.join(__dirname, 'dist', 'bin'),
  repoRootDir = repoRoot,
  preserveNewerOutput = true, // Developer helper contract; CLI and builder always replace.
  allowDebug = argv.includes('--allow-debug') || env.FLINT_ALLOW_DEBUG_DAEMON === '1',
  verify = null,
} = {}) {
  const isWin = platform === 'win32';
  const isDarwin = platform === 'darwin';
  const exeName = isWin ? 'flint-daemon.exe' : 'flint-daemon';
  const force = argv.includes('--force');
  const hasExplicitBin = env.FLINT_DAEMON_BIN != null && env.FLINT_DAEMON_BIN !== '';

  const requestedArch = resolveArchName(arch ?? readCliOption(argv, 'arch') ?? env.FLINT_DAEMON_ARCH);
  const requestedTarget =
    rustTarget ??
    readCliOption(argv, 'target') ??
    env.FLINT_DAEMON_TARGET ??
    (isDarwin && requestedArch ? resolveDarwinTargetTriple(requestedArch) : null);
  const requestedProfile = profile ?? readCliOption(argv, 'profile') ?? env.FLINT_DAEMON_PROFILE ?? null;

  const targetDir = env.CARGO_TARGET_DIR ?? path.join(repoRootDir, 'target');
  const releaseProfiles = requestedProfile
    ? [requestedProfile]
    : ['flint-release', 'release'];
  const profiles = allowDebug && !releaseProfiles.includes('debug')
    ? [...releaseProfiles, 'debug']
    : releaseProfiles;

  // Build ordered candidate search roots:
  // 1. Explicit FLINT_DAEMON_BIN is authoritative (a typo never silently falls back).
  // 2. On target-qualified builds (e.g. target/aarch64-apple-darwin/flint-release/flint-daemon),
  //    check target/<triple>/<profile> before the default target/<profile>.
  const candidates = [];
  if (hasExplicitBin) {
    candidates.push({ profile: 'custom', targetTriple: requestedTarget, path: path.resolve(env.FLINT_DAEMON_BIN) });
  } else if (targetDir.trim()) {
    const targetSubdirs = [];
    if (requestedTarget) {
      targetSubdirs.push(requestedTarget);
    }
    // Fall back to default target/<profile> when no explicit target triple is set,
    // or when the requested triple matches the host architecture on macOS.
    const hostDarwinTriple = isDarwin ? resolveDarwinTargetTriple(process.arch) : null;
    if (!requestedTarget || !isDarwin || requestedTarget === hostDarwinTriple) {
      targetSubdirs.push(null);
    }
    for (const targetTriple of targetSubdirs) {
      for (const candidateProfile of profiles) {
        const segments = targetTriple
          ? [targetDir, targetTriple, candidateProfile, exeName]
          : [targetDir, candidateProfile, exeName];
        candidates.push({
          profile: candidateProfile,
          targetTriple,
          path: path.resolve(...segments),
        });
      }
    }
  }

  let resolved;
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate.path);
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size === 0) break;
      if (!hasExplicitBin) {
        // Only the selected Cargo profile is a source. In particular, a
        // redirected checkout target must not lead back into staged output.
        const root = env.CARGO_TARGET_DIR
          ? fs.realpathSync(targetDir)
          : path.join(fs.realpathSync(repoRootDir), 'target');
        const profileRoot = candidate.targetTriple
          ? path.join(root, candidate.targetTriple, candidate.profile)
          : path.join(root, candidate.profile);
        const relative = path.relative(profileRoot, real);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) break;
      }
      resolved = { ...candidate, path: real };
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  if (!resolved) {
    const tried = candidates.map(c => c.path).join(', ');
    console.error(
      `[stage-daemon] No valid sidecar at the configured source. Build the repository release target or set FLINT_DAEMON_BIN.${tried ? ` Checked: ${tried}` : ''}`,
    );
    return { status: 'missing' };
  }

  if (resolved.profile === 'debug') {
    console.warn(
      `[stage-daemon] Release binary not found; staging debug daemon from ${resolved.path}`,
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, exeName);

  const expectedDarwinArch = isDarwin
    ? normalizeDarwinArch(requestedArch ?? requestedTarget)
    : null;

  const runVerification = (binPath) => {
    if (isDarwin && process.platform === 'darwin') {
      verifyDarwinBinaryArch(binPath, { expectedArch: expectedDarwinArch, platform: 'darwin' });
    }
    if (typeof verify === 'function') {
      verify(binPath);
    }
  };

  const overwriteDecision = preserveNewerOutput && shouldSkipStagingOverwrite({
    outPath,
    resolvedPath: resolved.path,
    hasExplicitBin,
    force,
  });
  if (overwriteDecision && overwriteDecision.skip) {
    console.log(
      `[stage-daemon] Keeping existing newer ${exeName} at ${outPath} ` +
        `(${new Date(overwriteDecision.outMtimeMs).toISOString()}) instead of older ` +
        `${resolved.path} (${new Date(overwriteDecision.sourceMtimeMs).toISOString()}). ` +
        `Pass --force or set FLINT_DAEMON_BIN to overwrite.`,
    );
    runVerification(outPath);
    return { status: 'skipped', outPath, sourcePath: resolved.path };
  }

  // Replace the directory entry rather than following a stale destination symlink.
  const tmp = path.join(outDir, `.${exeName}.${randomUUID()}.tmp`);
  try {
    fs.copyFileSync(resolved.path, tmp, fs.constants.COPYFILE_EXCL);
    if (!isWin) fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, outPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  const stats = fs.statSync(outPath);
  console.log(
    `[stage-daemon] Staged ${exeName} (${(stats.size / (1024 * 1024)).toFixed(2)} MiB) from ${resolved.path} -> ${outPath}`,
  );
  runVerification(outPath);
  return { status: 'staged', outPath, sourcePath: resolved.path };
}

/**
 * 对待落位的内置 Node.js 二进制执行 `resources/node/VERSION.json` 的
 * size + SHA-256 强校验（非归档校验 `size`/`sha256`，归档解压产物强制校验
 * `extractedSize`/`extractedSha256`），防止 gitignored 残留旧文件或被替换文件静默进包。
 */
export function verifyBundledNodeIntegrity(
  filePath,
  targetKey,
  { repoRootDir = repoRoot, manifest = null } = {},
) {
  const manifestPath = path.join(repoRootDir, 'resources', 'node', 'VERSION.json');
  const resolvedManifest = manifest ?? JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const asset = resolvedManifest?.assets?.[targetKey];
  if (!asset) {
    throw new Error(
      `[stage-node] Missing pinned Node.js metadata for ${targetKey} in ${manifestPath}.`,
    );
  }
  const expectedSize = asset.archive ? asset.extractedSize : asset.size;
  const expectedSha = asset.archive ? asset.extractedSha256 : asset.sha256;
  if (
    !/^[a-f0-9]{64}$/.test(expectedSha ?? '') ||
    !Number.isSafeInteger(expectedSize) ||
    expectedSize <= 0
  ) {
    throw new Error(
      `[stage-node] Missing or invalid pinned Node.js ${asset.archive ? 'extracted ' : ''}checksum/size for ${targetKey} in ${manifestPath}.`,
    );
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size !== expectedSize) {
    throw new Error(
      `[stage-node] Bundled Node.js size mismatch for ${targetKey} (${filePath}): ` +
        `expected ${expectedSize} bytes, got ${stat.size}. ` +
        `Re-run: node scripts/prepare-node-runtime.mjs --target ${targetKey}`,
    );
  }
  const actualSha = createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  if (actualSha !== expectedSha) {
    throw new Error(
      `[stage-node] Bundled Node.js SHA-256 mismatch for ${targetKey} (${filePath}): ` +
        `expected ${expectedSha}, got ${actualSha}. ` +
        `Re-run: node scripts/prepare-node-runtime.mjs --target ${targetKey}`,
    );
  }
  return { version: resolvedManifest.version, sha256: actualSha, size: stat.size };
}

/**
 * 将当前目标平台对应的官方独立 Node.js 22 LTS 单可执行文件落位到
 * `<resourcesDir>/node/node(.exe)`。仅覆盖 Windows x64 与 macOS arm64；
 * macOS x64 与 Linux 按当前项目规则跳过，并明确输出告警。
 */
export function stageBundledNodeRuntime({
  resourcesDir,
  platform,
  archName,
  repoRootDir = repoRoot,
  env = process.env,
  unpacked = false,
  manifest = null,
  verifyArch = null,
} = {}) {
  const allowMissing = unpacked;
  const targetKey =
    platform === 'win32' && archName === 'x64'
      ? 'win32-x64'
      : platform === 'darwin' && archName === 'arm64'
        ? 'darwin-arm64'
        : null;

  if (!targetKey) {
    if (platform === 'darwin' && archName === 'x64') {
      console.warn(
        '[stage-node] WARNING: macOS x64 packages do NOT bundle Node.js 22+. ' +
          'Default macOS builds are arm64-only; x64 users must install system Node.js 22+ manually.',
      );
    } else {
      console.log(
        `[stage-node] Skipping bundled Node.js 22+ for ${platform}/${archName ?? 'unknown'}.`,
      );
    }
    return { status: 'skipped', reason: platform === 'darwin' && archName === 'x64' ? 'macos-x64-no-bundled-node' : 'unsupported-target' };
  }

  const binaryName = targetKey === 'win32-x64' ? 'node.exe' : 'node';
  const explicit = env.FLINT_NODE_BIN?.trim();
  const sourcePath = explicit
    ? path.resolve(explicit)
    : path.join(repoRootDir, 'resources', 'node', targetKey, binaryName);

  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile() || fs.statSync(sourcePath).size === 0) {
    if (allowMissing) {
      console.warn(
        `[stage-node] Bundled Node.js 22+ missing at ${sourcePath}; continuing (unpacked --dir).`,
      );
      return { status: 'missing', sourcePath };
    }
    throw new Error(
      `[stage-node] Missing bundled Node.js 22+ binary for ${targetKey} at ${sourcePath}. ` +
        `Run: node scripts/prepare-node-runtime.mjs --target ${targetKey}`,
    );
  }

  const effectiveManifest = manifest ?? JSON.parse(
    fs.readFileSync(path.join(repoRootDir, 'resources', 'node', 'VERSION.json'), 'utf8'),
  );
  const asset = effectiveManifest?.assets?.[targetKey];
  if (!asset) {
    throw new Error(`[stage-node] Missing pinned Node.js metadata for ${targetKey}.`);
  }
  if (asset.archive) {
    const markerPath = path.join(path.dirname(sourcePath), '.version');
    const expectedMarker = `${effectiveManifest.version}:${asset.sha256}`;
    if (!fs.existsSync(markerPath) || fs.readFileSync(markerPath, 'utf8').trim() !== expectedMarker) {
      throw new Error(
        `[stage-node] Bundled Node.js version marker mismatch for ${targetKey} (${sourcePath}). ` +
          `Expected ${expectedMarker}. Re-run: node scripts/prepare-node-runtime.mjs --target ${targetKey}`,
      );
    }
  }

  const outDir = path.join(resourcesDir, 'node');
  if (fs.lstatSync(outDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('[stage-node] Refusing a redirected bundle node directory.');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, binaryName);
  const tmp = path.join(outDir, `.${binaryName}.${randomUUID()}.tmp`);
  try {
    fs.copyFileSync(sourcePath, tmp, fs.constants.COPYFILE_EXCL);
    // 在 rename 前对临时副本本身做强校验，彻底绑定最终落位字节，防止复制窗口被替换。
    verifyBundledNodeIntegrity(tmp, targetKey, { repoRootDir, manifest: effectiveManifest });
    if (platform !== 'win32') {
      fs.chmodSync(tmp, 0o755);
    }
    if (platform === 'darwin' && (typeof verifyArch === 'function' || process.platform === 'darwin')) {
      const checkArch = verifyArch ?? verifyDarwinBinaryArch;
      checkArch(tmp, { expectedArch: 'arm64', platform: 'darwin' });
    }
    fs.renameSync(tmp, outPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  const stats = fs.statSync(outPath);
  console.log(
    `[stage-node] Staged bundled Node.js ${binaryName} (${(stats.size / (1024 * 1024)).toFixed(2)} MiB) from ${sourcePath} -> ${outPath}`,
  );
  return { status: 'staged', outPath, sourcePath, targetKey };
}

/** 判断当前 electron-builder 调用是否为开发用 `--dir` / `dir` 目标。 */
export function isUnpackedDirBuild(argv = process.argv, targets = []) {
  const hasDirFlag = Array.isArray(argv) && argv.includes('--dir');
  const hasTargets = Array.isArray(targets) && targets.length > 0;
  const hasDirTarget = hasTargets && targets.some(target => target?.name === 'dir');
  const allDirOrEmpty = !hasTargets || targets.every(target => target?.name === 'dir');
  return (hasDirFlag || hasDirTarget) && allDirOrEmpty;
}

// Builder hook: do not rely on a previous CLI invocation or its host platform.
export async function afterPack({ appOutDir, arch, electronPlatformName, packager, targets }) {
  const resourcesDir = packager.getResourcesDir(appOutDir);
  const outDir = path.join(resourcesDir, 'bin');
  const relative = path.relative(appOutDir, resourcesDir);
  const expected = path.resolve(fs.realpathSync(appOutDir), relative);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      path.relative(expected, fs.realpathSync(resourcesDir)) !== '' ||
      fs.lstatSync(outDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('[stage-daemon] Refusing a redirected bundle resources directory.');
  }
  const archName = resolveArchName(arch);
  const rustTarget = electronPlatformName === 'darwin' ? resolveDarwinTargetTriple(archName) : null;
  const expectedDarwinArch = electronPlatformName === 'darwin' ? normalizeDarwinArch(archName) : null;

  // Only the unpacked development command opts into a Cargo debug fallback.
  const unpacked = isUnpackedDirBuild(process.argv, targets);
  // A Linux packager cannot run a Windows ACP probe. Require a build receipt
  // tied to the actual staged bytes; never accept a bare cargo xwin output.
  const windowsRelease = electronPlatformName === 'win32' && !unpacked;
  const shouldProbe = electronPlatformName === process.platform &&
    (windowsRelease || process.env.FLINT_SKIP_DAEMON_VERIFY !== '1');
  const result = runStageDaemon({
    argv: [],
    allowDebug: unpacked, // An inherited development environment must not change a release source.
    platform: electronPlatformName,
    arch: archName,
    rustTarget,
    outDir,
    preserveNewerOutput: false,
    verify: shouldProbe
      ? (binPath) => verifyDaemon(binPath, { platform: electronPlatformName, expectedArch: expectedDarwinArch })
      : null,
  });
  if (result.status !== 'staged' || fs.readdirSync(outDir).length !== 1) {
    throw new Error('[stage-daemon] Expected only the selected daemon in the bundle bin directory.');
  }
  if (windowsRelease && process.platform !== 'win32') {
    verifyWindowsBuildReceipt(result.sourcePath, result.outPath, archName);
  }
  // 将目标平台独立 Node.js 22+ 单文件落位到 resources/node/node(.exe)；
  // Windows 官方 node.exe 自带 OpenJS Foundation 签名，此处不重签覆盖。
  stageBundledNodeRuntime({
    resourcesDir,
    platform: electronPlatformName,
    archName,
    unpacked,
  });
  // Windows normally signs extraResources executables during the copy step.
  if (electronPlatformName === 'win32') {
    const { signAndEditExecutable, signExecutable } = packager.platformSpecificBuildOptions;
    if (signAndEditExecutable !== false && signExecutable !== false) {
      const sign = packager.signIf ?? packager.sign;
      await sign.call(packager, result.outPath);
    }
  }
  // macOS preview builds with CSC_IDENTITY_AUTO_DISCOVERY=false skip
  // electron-builder's sign/afterSign pipeline. Apply a valid bottom-up ad-hoc
  // signature here (before DMG/ZIP creation) so Apple Silicon can launch the app.
  if (electronPlatformName === 'darwin' && process.platform === 'darwin') {
    ensureMacosAdhocSignature({
      appOutDir,
      productFilename: packager?.appInfo?.productFilename,
    });
  }
}

const isMainModule = import.meta.main ?? (
  typeof process.argv[1] === 'string' && fs.existsSync(process.argv[1]) &&
  path.relative(fs.realpathSync(process.argv[1]), scriptPath) === ''
);

if (isMainModule) {
  const result = runStageDaemon({
    preserveNewerOutput: false,
    verify: process.env.FLINT_SKIP_DAEMON_VERIFY === '1' ? null : verifyDaemon,
  });
  if (result.status === 'missing') {
    process.exit(1);
  }
}
