#!/usr/bin/env node

/**
 * Version info generation script
 * Generates version file with version, build date, Git info at build time
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const {
  printSuccess,
  printInfo,
  printWarning,
  colors,
  colorize,
} = require('./console-style.cjs');

const packageJsonPath = path.resolve(__dirname, '../package.json');

function readRootPackageVersion(repoRoot = path.resolve(__dirname, '..')) {
  const pkgPath = path.resolve(repoRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  return pkg.version;
}

function resolveDefaultProductDisplayName(repoRoot = path.resolve(__dirname, '..')) {
  try {
    const productLocalePath = path.resolve(repoRoot, 'products/flint/locales/en-US.json');
    const productLocale = JSON.parse(fs.readFileSync(productLocalePath, 'utf-8'));
    const displayName = productLocale['product.desktop.name'];
    if (typeof displayName === 'string' && displayName.trim()) {
      return displayName.trim();
    }
  } catch {
    // Fall back to Flint if the default product locale cannot be read.
  }
  return 'Flint';
}

function parseBuildEnv(args) {
  const index = args.indexOf('--build-env');
  const buildEnv = index >= 0 ? args[index + 1] : undefined;
  if (!['development', 'production', 'preview'].includes(buildEnv)) {
    throw new Error('Expected --build-env development|production|preview');
  }
  return buildEnv;
}

function readArg(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function getGitInfo(repoRoot = path.resolve(__dirname, '..')) {
  const envCommitFull =
    process.env.OPENBITFUN_GIT_COMMIT?.trim()
    || process.env.GIT_COMMIT?.trim()
    || process.env.GITHUB_SHA?.trim();
  const envBranch =
    process.env.OPENBITFUN_GIT_BRANCH?.trim()
    || process.env.GIT_BRANCH?.trim()
    || process.env.GITHUB_REF_NAME?.trim();
  if (envCommitFull) {
    return {
      gitCommit: envCommitFull.substring(0, 7),
      gitCommitFull: envCommitFull,
      gitBranch: envBranch || undefined,
    };
  }

  try {
    const execOptions = {
      encoding: 'utf-8',
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    };
    const gitCommitFull = execSync('git rev-parse HEAD', execOptions).trim();
    const gitCommit = gitCommitFull.substring(0, 7);
    let gitBranch = execSync('git rev-parse --abbrev-ref HEAD', execOptions).trim();
    if (gitBranch === 'HEAD' && process.env.GITHUB_REF_NAME?.trim()) {
      gitBranch = process.env.GITHUB_REF_NAME.trim();
    }

    return {
      gitCommit,
      gitCommitFull,
      gitBranch
    };
  } catch (_error) {
    printWarning('Could not get Git info (may not be a Git repo)');
    return {
      gitCommit: undefined,
      gitCommitFull: undefined,
      gitBranch: undefined
    };
  }
}

function generateVersionInfo(buildEnv, options = {}) {
  const repoRoot = options.repoRoot || path.resolve(__dirname, '..');
  const gitInfo = getGitInfo(repoRoot);
  const now = Date.now();
  const buildDate = new Date(now).toISOString();
  const buildTimestamp = now;
  const isDev = buildEnv === 'development';
  const releaseChannel = process.env.OPENBITFUN_RELEASE_CHANNEL || 'stable';
  if (!['stable', 'beta', 'nightly'].includes(releaseChannel)) {
    throw new Error(`Unsupported OPENBITFUN_RELEASE_CHANNEL: ${releaseChannel}`);
  }

  const releaseTag = process.env.OPENBITFUN_RELEASE_TAG?.trim() || undefined;

  const versionInfo = {
    name: process.env.OPENBITFUN_PRODUCT_DISPLAY_NAME?.trim() || resolveDefaultProductDisplayName(repoRoot),
    version: readRootPackageVersion(repoRoot),
    buildDate,
    buildTimestamp,
    buildEnv,
    releaseChannel,
    ...(releaseTag ? { releaseTag } : {}),
    isDev,
    ...gitInfo
  };

  return versionInfo;
}

function writeFileAtomic(outputPath, content) {
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, outputPath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failures.
    }
    fs.writeFileSync(outputPath, content, 'utf-8');
  }
}

function saveVersionInfoToJson(versionInfo, outputRoot) {
  const outputPath = path.resolve(outputRoot, 'src/web-ui/public/version.json');
  writeFileAtomic(outputPath, JSON.stringify(versionInfo, null, 2));
}

function saveVersionInfoToTS(versionInfo, outputRoot) {
  const outputPath = path.resolve(outputRoot, 'src/web-ui/src/generated/version.ts');
  const content = `/**
 * Auto-generated version info. Do not edit.
 * Generated: ${new Date().toISOString()}
 */

import type { VersionInfo } from '../shared/types/version';

export const VERSION_INFO: VersionInfo = ${JSON.stringify(versionInfo, null, 2)};
`;
  writeFileAtomic(outputPath, content);
}

function generateHtmlInjectionScript(versionInfo) {
  return `<script>
  // Version info injected at build time
  window.__VERSION_INFO__ = ${JSON.stringify(versionInfo).replace(/</g, '\\u003c')};
  document.title = window.__VERSION_INFO__.name;
</script>`;
}

function writeVersionFiles(versionInfo, outputRoot) {
  saveVersionInfoToJson(versionInfo, outputRoot);
  saveVersionInfoToTS(versionInfo, outputRoot);

  const htmlScript = generateHtmlInjectionScript(versionInfo);
  const htmlScriptPath = path.resolve(outputRoot, 'src/web-ui/src/generated/version-injection.html');
  writeFileAtomic(htmlScriptPath, htmlScript);
}

function ensureFreshVersionFiles(buildEnv, outputRoot, options = {}) {
  const repoRoot = options.repoRoot || path.resolve(__dirname, '..');
  const maxAgeMs = typeof options.maxAgeMs === 'number' ? options.maxAgeMs : 60_000;
  const fresh = generateVersionInfo(buildEnv, { repoRoot });
  const jsonPath = path.resolve(outputRoot, 'src/web-ui/public/version.json');
  const tsPath = path.resolve(outputRoot, 'src/web-ui/src/generated/version.ts');
  const htmlPath = path.resolve(outputRoot, 'src/web-ui/src/generated/version-injection.html');

  if (fs.existsSync(jsonPath) && fs.existsSync(tsPath) && fs.existsSync(htmlPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
      const ageMs = typeof existing.buildTimestamp === 'number'
        ? Math.abs(Date.now() - existing.buildTimestamp)
        : Number.POSITIVE_INFINITY;
      const matchesCurrent =
        existing.name === fresh.name
        && existing.version === fresh.version
        && existing.buildEnv === fresh.buildEnv
        && existing.releaseChannel === fresh.releaseChannel
        && existing.isDev === fresh.isDev
        && existing.gitCommit === fresh.gitCommit
        && existing.gitBranch === fresh.gitBranch
        && ageMs < maxAgeMs;
      if (matchesCurrent) {
        return existing;
      }
    } catch {
      // Regenerate below when existing version metadata cannot be parsed.
    }
  }

  writeVersionFiles(fresh, outputRoot);
  return fresh;
}

function main() {
  const args = process.argv.slice(2);
  const buildEnv = parseBuildEnv(args);
  const outputRoot = path.resolve(readArg(args, '--output-root') || path.resolve(__dirname, '..'));
  const versionInfo = generateVersionInfo(buildEnv);

  writeVersionFiles(versionInfo, outputRoot);

  const gitStr = versionInfo.gitCommit ? ` ${versionInfo.gitBranch}@${versionInfo.gitCommit}` : '';
  printSuccess(`${versionInfo.name} v${versionInfo.version}${gitStr}`);
}

module.exports = {
  packageJsonPath,
  resolveDefaultProductDisplayName,
  parseBuildEnv,
  getGitInfo,
  generateVersionInfo,
  generateHtmlInjectionScript,
  writeVersionFiles,
  ensureFreshVersionFiles,
};

if (require.main === module) {
  try {
    main();
  } catch (err) {
    printWarning('Version info generation failed: ' + (err.message || err));
    process.exit(1);
  }
}

