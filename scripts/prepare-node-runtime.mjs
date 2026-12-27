#!/usr/bin/env node
/**
 * 下载并校验 Flint 随包内置的官方独立 Node.js 22 LTS 单可执行文件。
 *
 * 目标范围：
 * - Windows x64 (`win32-x64`): 直接下载 `win-x64/node.exe`
 * - macOS Apple Silicon (`darwin-arm64`): 下载官方 `.tar.xz` 并仅提取 `bin/node`
 *
 * 说明：
 * - 按项目约束默认跳过 macOS Intel (`darwin-x64`)；
 * - 强制 SHA-256 + 字节大小校验，下载失败或校验失败直接报错；
 * - 支持本地缓存目录（可通过 `FLINT_NODE_CACHE_DIR` 覆盖）与官方源 -> 国内镜像回退。
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_NODE_RESOURCE_DIR = join(ROOT, 'resources', 'node');
export const SUPPORTED_NODE_TARGETS = Object.freeze(['win32-x64', 'darwin-arm64']);

const TARGET_ALIASES = Object.freeze({
  'win32/x64': 'win32-x64',
  'win32-x64': 'win32-x64',
  'win-x64': 'win32-x64',
  'x86_64-pc-windows-msvc': 'win32-x64',
  'darwin/arm64': 'darwin-arm64',
  'darwin-arm64': 'darwin-arm64',
  'mac-arm64': 'darwin-arm64',
  'aarch64-apple-darwin': 'darwin-arm64',
});

const SKIPPED_TARGETS = new Set([
  'darwin/x64',
  'darwin-x64',
  'mac-x64',
  'x86_64-apple-darwin',
]);

export function resolveNodeRuntimeTarget({
  target,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const raw = (target || `${platform}/${arch}`).trim().toLowerCase();
  if (SKIPPED_TARGETS.has(raw)) {
    return null;
  }
  const resolved = TARGET_ALIASES[raw];
  if (!resolved) {
    throw new Error(`Unsupported bundled Node.js target: ${target || `${platform}/${arch}`}`);
  }
  return resolved;
}

export function loadNodeRuntimeManifest(resourceDir = DEFAULT_NODE_RESOURCE_DIR) {
  const manifestPath = join(resourceDir, 'VERSION.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!manifest || typeof manifest.version !== 'string' || !/^22\.\d+\.\d+$/.test(manifest.version)) {
    throw new Error(`Invalid pinned Node.js 22 LTS version in ${manifestPath}`);
  }
  return manifest;
}

export function getNodeRuntimeAsset(manifest, targetKey) {
  const asset = manifest?.assets?.[targetKey];
  if (
    !asset ||
    typeof asset.file !== 'string' ||
    !asset.file.trim() ||
    typeof asset.binaryName !== 'string' ||
    !/^[a-f0-9]{64}$/.test(asset.sha256) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0
  ) {
    throw new Error(`Missing or invalid pinned Node.js asset metadata for ${targetKey}`);
  }
  if (asset.archive) {
    if (typeof asset.archiveEntry !== 'string' || !asset.archiveEntry.trim()) {
      throw new Error(`Missing archiveEntry for archived Node.js asset ${targetKey}`);
    }
    if (
      !Number.isSafeInteger(asset.extractedSize) ||
      asset.extractedSize <= 0 ||
      !/^[a-f0-9]{64}$/.test(asset.extractedSha256 ?? '')
    ) {
      throw new Error(
        `Missing or invalid extractedSize/extractedSha256 for archived Node.js asset ${targetKey}`,
      );
    }
  }
  return asset;
}

export function buildNodeDownloadUrls(manifest, asset, env = process.env) {
  const bases = [];
  const customMirror = env.FLINT_NODE_MIRROR?.trim();
  if (customMirror) {
    bases.push(customMirror.replace(/\/+$/, ''));
  }
  if (typeof manifest.officialBaseUrl === 'string' && manifest.officialBaseUrl.trim()) {
    bases.push(manifest.officialBaseUrl.trim().replace(/\/+$/, ''));
  }
  if (Array.isArray(manifest.mirrorBaseUrls)) {
    for (const mirror of manifest.mirrorBaseUrls) {
      if (typeof mirror === 'string' && mirror.trim()) {
        bases.push(mirror.trim().replace(/\/+$/, ''));
      }
    }
  }
  const seen = new Set();
  const urls = [];
  for (const base of bases) {
    const url = `${base}/v${manifest.version}/${asset.file}`;
    if (!seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  if (urls.length === 0) {
    throw new Error('No Node.js download URLs configured');
  }
  return urls;
}

export function defaultNodeCacheDir(env = process.env, platform = process.platform) {
  const override = env.FLINT_NODE_CACHE_DIR?.trim();
  if (override) {
    return resolve(override);
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(os.homedir(), 'AppData', 'Local');
    return join(localAppData, 'Flint', 'cache', 'node-runtime');
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  if (xdgCache) {
    return join(xdgCache, 'flint', 'node-runtime');
  }
  return join(os.homedir(), '.cache', 'flint', 'node-runtime');
}

export function nodeRuntimeBinaryPath({
  target,
  platform = process.platform,
  arch = process.arch,
  resourceDir = DEFAULT_NODE_RESOURCE_DIR,
} = {}) {
  const targetKey = resolveNodeRuntimeTarget({ target, platform, arch });
  if (!targetKey) {
    return null;
  }
  const binaryName = targetKey === 'win32-x64' ? 'node.exe' : 'node';
  return join(resourceDir, targetKey, binaryName);
}

export function computeFileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function verifyFileIntegrity(filePath, { sha256, size }) {
  if (!existsSync(filePath)) return false;
  const stat = statSync(filePath);
  if (!stat.isFile()) return false;
  if (size !== undefined && stat.size !== size) return false;
  if (sha256 !== undefined && computeFileSha256(filePath) !== sha256) return false;
  return true;
}

export function downloadWithCurl(url, destination) {
  const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const result = spawnSync(
    curl,
    [
      '--fail',
      '--location',
      '--silent',
      '--show-error',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--retry',
      '3',
      '--connect-timeout',
      '20',
      '--max-time',
      '300',
      '--output',
      destination,
      url,
    ],
    { encoding: 'utf8', windowsHide: true, shell: false },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `Failed to download ${url}: ${result.error?.message || result.stderr?.trim() || result.status}`,
    );
  }
}

export function extractArchiveBinary(archivePath, archiveEntry, destinationPath, expected = null) {
  const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const tempDir = join(dirname(destinationPath), `.extract-${randomUUID()}`);
  mkdirSync(tempDir, { recursive: true });
  try {
    const result = spawnSync(
      tar,
      ['-xJf', archivePath, '-C', tempDir, archiveEntry],
      { encoding: 'utf8', windowsHide: true, shell: false },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `Failed to extract ${archiveEntry} from ${archivePath}: ${result.error?.message || result.stderr?.trim() || result.status}`,
      );
    }
    const extractedPath = join(tempDir, ...archiveEntry.split('/'));
    if (!existsSync(extractedPath)) {
      throw new Error(`Archive entry missing after extraction: ${archiveEntry}`);
    }
    const tmpDest = `${destinationPath}.staging-${randomUUID()}`;
    try {
      copyFileSync(extractedPath, tmpDest);
      if (expected && !verifyFileIntegrity(tmpDest, expected)) {
        throw new Error(
          `Extracted Node.js SHA-256 or size mismatch before rename (expected sha256=${expected.sha256}, size=${expected.size})`,
        );
      }
      chmodSync(tmpDest, 0o755);
      renameSync(tmpDest, destinationPath);
    } finally {
      rmSync(tmpDest, { force: true });
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function downloadWithFallback(urls, destination, downloader = downloadWithCurl) {
  const errors = [];
  for (const url of urls) {
    rmSync(destination, { force: true });
    try {
      downloader(url, destination);
      return url;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`All Node.js download sources failed:\n- ${errors.join('\n- ')}`);
}

export function ensureNodeRuntimeBinary(options = {}) {
  const resourceDir = options.resourceDir || DEFAULT_NODE_RESOURCE_DIR;
  const env = options.env || process.env;
  const targetKey = resolveNodeRuntimeTarget({
    target: options.target,
    platform: options.platform,
    arch: options.arch,
  });
  if (!targetKey) {
    return { status: 'skipped', reason: 'macos-x64-skipped', path: null, target: null };
  }

  const manifest = options.manifest || loadNodeRuntimeManifest(resourceDir);
  const asset = getNodeRuntimeAsset(manifest, targetKey);
  const targetDir = join(resourceDir, targetKey);
  const outPath = join(targetDir, asset.binaryName);
  const cacheDir = options.cacheDir || defaultNodeCacheDir(env, options.platform);
  const cacheFileName = `${manifest.version}-${targetKey}-${asset.file.replace(/[\\/]/g, '_')}`;
  const cachedAssetPath = join(cacheDir, cacheFileName);

  // 非归档单文件（win32-x64/node.exe）落位后即可直接按官方 SHA-256 秒级复用。
  if (!asset.archive && verifyFileIntegrity(outPath, asset)) {
    return { status: 'cached', source: 'staged', target: targetKey, path: outPath, version: manifest.version };
  }

  // 归档产物必须同时校验版本标记与解压后二进制的 size + SHA-256，防止保留标记但替换文件。
  const versionMarkerPath = join(targetDir, '.version');
  const extractedValid = () => {
    if (!existsSync(outPath)) return false;
    if (
      !Number.isSafeInteger(asset.extractedSize) ||
      asset.extractedSize <= 0 ||
      !/^[a-f0-9]{64}$/.test(asset.extractedSha256 ?? '')
    ) {
      return false;
    }
    return verifyFileIntegrity(outPath, {
      size: asset.extractedSize,
      sha256: asset.extractedSha256,
    });
  };
  if (
    asset.archive &&
    existsSync(versionMarkerPath) &&
    readFileSync(versionMarkerPath, 'utf8').trim() === `${manifest.version}:${asset.sha256}` &&
    extractedValid()
  ) {
    if (process.platform !== 'win32') chmodSync(outPath, 0o755);
    return { status: 'cached', source: 'staged', target: targetKey, path: outPath, version: manifest.version };
  }

  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });

  let downloadedFrom = null;
  if (!verifyFileIntegrity(cachedAssetPath, asset)) {
    rmSync(cachedAssetPath, { force: true });
    const tempDownload = `${cachedAssetPath}.download-${randomUUID()}`;
    const urls = buildNodeDownloadUrls(manifest, asset, env);
    try {
      downloadedFrom = downloadWithFallback(urls, tempDownload, options.download || downloadWithCurl);
      if (!verifyFileIntegrity(tempDownload, asset)) {
        throw new Error(
          `Node.js SHA-256 or size mismatch for ${asset.file} (expected sha256=${asset.sha256}, size=${asset.size})`,
        );
      }
      renameSync(tempDownload, cachedAssetPath);
    } finally {
      rmSync(tempDownload, { force: true });
    }
  }

  if (asset.archive) {
    const expectedExtracted = { size: asset.extractedSize, sha256: asset.extractedSha256 };
    if (options.extract) {
      const tmpExtract = `${outPath}.staging-${randomUUID()}`;
      try {
        options.extract(cachedAssetPath, asset.archiveEntry, tmpExtract, expectedExtracted);
        if (!verifyFileIntegrity(tmpExtract, expectedExtracted)) {
          throw new Error(
            `Extracted Node.js SHA-256 or size mismatch for ${targetKey} (expected sha256=${asset.extractedSha256}, size=${asset.extractedSize})`,
          );
        }
        if (process.platform !== 'win32') chmodSync(tmpExtract, 0o755);
        renameSync(tmpExtract, outPath);
      } finally {
        rmSync(tmpExtract, { force: true });
      }
    } else {
      extractArchiveBinary(cachedAssetPath, asset.archiveEntry, outPath, expectedExtracted);
    }
    const markerTmp = `${versionMarkerPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(markerTmp, `${manifest.version}:${asset.sha256}\n`, 'utf8');
      renameSync(markerTmp, versionMarkerPath);
    } finally {
      rmSync(markerTmp, { force: true });
    }
  } else {
    const tmpOut = `${outPath}.staging-${randomUUID()}`;
    try {
      copyFileSync(cachedAssetPath, tmpOut);
      renameSync(tmpOut, outPath);
    } finally {
      rmSync(tmpOut, { force: true });
    }
  }

  if (targetKey !== 'win32-x64' && process.platform !== 'win32') {
    chmodSync(outPath, 0o755);
  }

  return {
    status: downloadedFrom ? 'downloaded' : 'staged-from-cache',
    source: downloadedFrom,
    target: targetKey,
    path: outPath,
    version: manifest.version,
  };
}

function parseCliArgs(argv) {
  let target;
  let allowSkip = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') {
      target = argv[++i];
      if (!target) throw new Error('--target requires a value');
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    } else if (arg === '--allow-skip') {
      allowSkip = true;
    }
  }
  return { target, allowSkip };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { target, allowSkip } = parseCliArgs(process.argv.slice(2));
  const result = ensureNodeRuntimeBinary({ target });
  if (result.status === 'skipped') {
    console.log(`[prepare-node-runtime] Skipped target (${target || `${process.platform}/${process.arch}`}): ${result.reason}`);
    if (!allowSkip && target) {
      // 显式要求 darwin-x64 时仍返回 0，避免手动 macOS x64 工作流意外中断，日志里明确说明未内置 Node。
      process.exitCode = 0;
    }
  } else {
    console.log(`[prepare-node-runtime] ${result.status} Node v${result.version} (${result.target}) -> ${result.path}`);
  }
}
