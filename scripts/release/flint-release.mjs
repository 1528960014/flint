#!/usr/bin/env node
// Flint standard release CLI. Wraps the whole production release chain as
// reviewable phases; every command it can run is rendered by
// buildExecutionPlan() so --dry-run prints the exact plan before anything
// happens. Side effects live only in the io passed to runReleasePhase().
//
// Red lines baked into the defaults:
//   - zero local cargo: version bumps refresh Cargo.lock on the remote builder
//     (scripts/set-build-version.mjs --remote-cargo-lock) or skip it entirely;
//   - heavy compilation only happens in the remote hot-cache checkout;
//   - staging never kills a running Flint process (atomic renames only).
//
// This CLI never publishes by itself: publish/macos/site are separate phases,
// each one requiring its explicit invocation.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertVersionStrictlyGreater,
  atomicStagePlan,
  buildApplyDeletionsCommand,
  buildExecutionPlan,
  buildOverlayManifest,
  buildOverlayPushCommand,
  buildReleaseFallbackEntry,
  buildRemoteBuildCommand,
  buildRemoteSha256Command,
  extractBaselineCommit,
  extractStageArtifacts,
  formatSha256Sums,
  injectWorkerFallbackEntry,
  parseNameStatusDiff,
  parseReleaseArgs,
  planPublishAssets,
  RELEASE_USAGE,
  summarizePlan,
  verifySiteRoutes,
} from './release-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function shellRun(command, { cwd = REPO_ROOT } = {}) {
  return spawnSync(command, {
    shell: true,
    encoding: 'utf8',
    cwd,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
}

function gitRun(args, { cwd = REPO_ROOT } = {}) {
  return spawnSync('git', args, { encoding: 'utf8', cwd, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function createDefaultIo() {
  return {
    run: shellRun,
    runGit: gitRun,
    hashFile: sha256File,
    fetchImpl: globalThis.fetch?.bind(globalThis),
    log: (...parts) => console.log(...parts),
    warn: (...parts) => console.warn(...parts),
    fs,
    tmpdir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'flint-release-')),
    repoRoot: REPO_ROOT,
  };
}

function assertOk(result, label) {
  if (result.error) {
    throw new Error(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}\n${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

function parseJsonOrThrow(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

async function runPlanPhase(io, opts) {
  io.log(`[flint-release] plan: preflight for ${opts.version} (${opts.tag})`);
  const branch = assertOk(io.runGit(['rev-parse', '--abbrev-ref', 'HEAD']), 'git rev-parse').stdout.trim();
  if (branch !== 'main') {
    throw new Error(`Releases run from main only; current branch is ${branch}`);
  }
  const status = assertOk(io.runGit(['status', '--porcelain']), 'git status').stdout;
  if (status.trim()) {
    if (!opts.allowDirty) {
      throw new Error(
        `The working tree is dirty (${status.trim().split('\n').length} changed entries). ` +
          'Commit or stash first, or pass --allow-dirty on a dedicated build machine.',
      );
    }
    io.warn('[flint-release] --allow-dirty: continuing with a dirty tree');
  }
  const pkg = parseJsonOrThrow(io.fs.readFileSync(path.join(io.repoRoot, 'package.json'), 'utf8'), 'package.json');
  assertVersionStrictlyGreater(opts.version, pkg.version);
  io.log(`[flint-release] version ${pkg.version} -> ${opts.version}: strictly increasing, OK`);
  const tags = assertOk(io.runGit(['ls-remote', '--tags', 'origin', `refs/tags/${opts.tag}`]), 'git ls-remote').stdout.trim();
  if (tags) {
    throw new Error(`Tag ${opts.tag} already exists on origin: release tags must never be reused`);
  }
  io.log(`[flint-release] tag ${opts.tag} is unused, OK`);
  return { branch, currentVersion: pkg.version };
}

async function runBumpPhase(io, opts) {
  io.log(`[flint-release] bump: writing version ${opts.version} into all eight version files`);
  const lockMode = opts.skipCargoLock
    ? '--skip-cargo-lock'
    : `--remote-cargo-lock ${opts.sshHost} --remote-workdir ${opts.remoteWorkdir}`;
  assertOk(
    io.run(`node scripts/set-build-version.mjs --version ${opts.version} ${lockMode}`),
    'set-build-version',
  );
  assertOk(io.run(`node scripts/verify-release-version-sync.mjs --version ${opts.version}`), 'verify-release-version-sync');
  io.log('[flint-release] bump: all version files aligned');
}

async function runBuildWinPhase(io, opts) {
  io.log(`[flint-release] build-win: probing baseline on ${opts.sshHost}:${opts.remoteWorkdir}`);
  const distJson = assertOk(
    io.run(`ssh "${opts.sshHost}" 'cat "${opts.remoteWorkdir}/${opts.distJson}"'`),
    `reading ${opts.distJson} from ${opts.sshHost}`,
  ).stdout;
  const baselineCommit = extractBaselineCommit(distJson);
  io.log(`[flint-release] build-win: remote checkout is at ${baselineCommit}`);

  const commitCheck = io.runGit(['cat-file', '-e', `${baselineCommit}^{commit}`]);
  if (commitCheck.status !== 0) {
    throw new Error(
      `Baseline commit ${baselineCommit} is not present locally. Run 'git fetch origin' first so the overlay diff can be computed.`,
    );
  }
  const diff = assertOk(io.runGit(['diff', '--name-status', baselineCommit, 'HEAD']), 'git diff').stdout;
  const { entries, invalid } = parseNameStatusDiff(diff);
  if (invalid.length > 0) {
    throw new Error(`git diff produced unreadable lines: ${invalid.join(' | ')}`);
  }
  const overlay = buildOverlayManifest(entries);
  overlay.warnings.forEach((warning) => io.warn(`[flint-release] overlay: ${warning}`));
  io.log(
    `[flint-release] build-win: overlay has ${overlay.files.length} changed file(s), ${overlay.deletions.length} deletion(s)`,
  );

  if (overlay.files.length === 0 && overlay.deletions.length === 0) {
    io.log('[flint-release] build-win: no drift against the baseline checkout, skipping overlay push');
  } else {
    const staging = io.tmpdir();
    try {
      const digestEntries = [];
      for (const file of overlay.files) {
        digestEntries.push({ path: file, sha256: await io.hashFile(path.join(io.repoRoot, file)) });
      }
      const listPath = path.join(staging, 'overlay-files.txt');
      const listFiles = [...overlay.files, '__overlay__/SHA256SUMS'];
      if (overlay.deletions.length > 0) {
        io.fs.writeFileSync(path.join(staging, 'deletions.txt'), `${overlay.deletions.join('\n')}\n`, 'utf8');
        listFiles.push('__overlay__/deletions.txt');
      }
      io.fs.writeFileSync(path.join(staging, 'SHA256SUMS'), formatSha256Sums(digestEntries), 'utf8');
      io.fs.writeFileSync(listPath, `${listFiles.join('\n')}\n`, 'utf8');

      assertOk(
        io.run(buildOverlayPushCommand({ sshHost: opts.sshHost, remoteWorkdir: opts.remoteWorkdir, listPath })),
        'pushing the overlay tar to the remote checkout',
      );
      if (overlay.files.length > 0) {
        assertOk(
          io.run(`ssh "${opts.sshHost}" 'cd "${opts.remoteWorkdir}" && sha256sum -c "__overlay__/SHA256SUMS"'`),
          'verifying pushed file digests on the remote side',
        );
      }
      if (overlay.deletions.length > 0) {
        assertOk(
          io.run(buildApplyDeletionsCommand({ sshHost: opts.sshHost, remoteWorkdir: opts.remoteWorkdir })),
          'applying the deletion manifest on the remote checkout',
        );
      }
    } finally {
      io.fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  io.log('[flint-release] build-win: running the 4-way parallel build (web-ui / web-ui-next / electron / cargo xwin)');
  const buildCommand = opts.remoteBuildCommand
    || buildRemoteBuildCommand({ sshHost: opts.sshHost, remoteWorkdir: opts.remoteWorkdir, cargoXwinCommand: opts.cargoXwinCommand });
  assertOk(io.run(buildCommand), 'remote 4-way parallel build + electron-builder');

  io.log('[flint-release] build-win: pulling result.json and verifying the produced artifacts');
  const resultText = assertOk(
    io.run(`ssh "${opts.sshHost}" 'cat "${opts.remoteWorkdir}/${opts.resultJson}"'`),
    `reading ${opts.resultJson} from ${opts.sshHost}`,
  ).stdout;
  const result = parseJsonOrThrow(resultText, opts.resultJson);
  if (result.version && result.version !== opts.version) {
    throw new Error(`Remote build produced version ${result.version}, expected ${opts.version}`);
  }
  return { baselineCommit, overlay, result };
}

async function runStagePhase(io, opts) {
  io.log('[flint-release] stage: reading the remote artifact manifest');
  const resultText = assertOk(
    io.run(`ssh "${opts.sshHost}" 'cat "${opts.remoteWorkdir}/${opts.resultJson}"'`),
    `reading ${opts.resultJson} from ${opts.sshHost}`,
  ).stdout;
  const { artifacts } = extractStageArtifacts(resultText);
  io.log(`[flint-release] stage: ${artifacts.length} artifact(s) to stage`);

  const remoteDigests = assertOk(
    io.run(buildRemoteSha256Command({ sshHost: opts.sshHost, paths: artifacts.map((artifact) => artifact.path) })),
    'taking sha256sum on the remote side',
  ).stdout;

  const downloadDir = io.tmpdir();
  const stagingRoot = path.resolve(opts.stagingRoot);
  try {
    io.fs.mkdirSync(stagingRoot, { recursive: true });
    const expectedEntries = [];
    for (const artifact of artifacts) {
      const name = path.posix.basename(artifact.path);
      const localPath = path.join(downloadDir, name);
      assertOk(
        io.run(`scp "${opts.sshHost}:${artifact.path}" "${localPath}"`),
        `downloading ${artifact.path}`,
      );
      const localDigest = await io.hashFile(localPath);
      const expectedDigest = (artifact.sha256 || remoteDigestFor(remoteDigests, artifact.path)).toLowerCase();
      if (localDigest !== expectedDigest) {
        throw new Error(
          `Digest mismatch for ${artifact.path}: remote manifest ${expectedDigest}, downloaded ${localDigest}. ` +
            'Staging aborted, nothing was written to the staging root.',
        );
      }
      expectedEntries.push({ path: artifact.path, sha256: expectedDigest });
      io.log(`[flint-release] stage: ${name} verified (${localDigest.slice(0, 12)}…)`);
    }

    for (const entry of expectedEntries) {
      const name = path.posix.basename(entry.path);
      const target = path.join(stagingRoot, name);
      const plan = atomicStagePlan(target);
      io.fs.copyFileSync(path.join(downloadDir, name), plan.tmpPath);
      io.fs.renameSync(plan.tmpPath, plan.finalPath);
      io.log(`[flint-release] stage: staged ${name} into ${stagingRoot} (atomic rename, running Flint processes untouched)`);
    }

    const sumsPath = path.join(stagingRoot, 'SHA256SUMS.txt');
    io.fs.writeFileSync(
      sumsPath,
      formatSha256Sums(expectedEntries.map((entry) => ({ path: path.posix.basename(entry.path), sha256: entry.sha256 }))),
      'utf8',
    );

    for (const archiveRoot of opts.archiveRoots) {
      const resolved = path.resolve(archiveRoot);
      io.fs.mkdirSync(resolved, { recursive: true });
      for (const entry of expectedEntries) {
        const name = path.posix.basename(entry.path);
        io.fs.copyFileSync(path.join(stagingRoot, name), path.join(resolved, name));
      }
      io.fs.copyFileSync(sumsPath, path.join(resolved, 'SHA256SUMS.txt'));
      io.log(`[flint-release] stage: archived to ${resolved}`);
    }
    return { staged: expectedEntries.map((entry) => path.posix.basename(entry.path)), stagingRoot };
  } finally {
    io.fs.rmSync(downloadDir, { recursive: true, force: true });
  }
}

function remoteDigestFor(sha256SumOutput, artifactPath) {
  const line = String(sha256SumOutput)
    .split('\n')
    .find((candidate) => candidate.trim().endsWith(artifactPath) || candidate.trim().split(/\s+/).slice(1).join(' ').replace(/^\*?/, '') === artifactPath);
  const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec((line || '').trim());
  if (!match) {
    throw new Error(`No remote digest found for ${artifactPath} in sha256sum output`);
  }
  return match[1];
}

async function runPublishPhase(io, opts) {
  io.log(`[flint-release] publish: checking ${opts.tag} on ${opts.repo}`);
  // gh release create makes the tag on the GitHub side, so the tag must not be
  // required locally; idempotency keys off the existing release instead.
  const view = io.run(`gh release view ${opts.tag} --repo ${opts.repo}`);
  const existingRelease = view.status === 0 && !view.error;
  const stagingRoot = path.resolve(opts.stagingRoot);
  if (!io.fs.existsSync(stagingRoot)) {
    throw new Error(`Staging root ${stagingRoot} does not exist. Run the stage phase first.`);
  }
  const assets = io.fs
    .readdirSync(stagingRoot)
    .filter((name) => /\.(exe|zip|tar\.gz)$/i.test(name) || name === 'SHA256SUMS.txt')
    .sort();
  if (assets.length === 0) {
    throw new Error(`No Windows artifacts found in ${stagingRoot}. Run the stage phase first.`);
  }
  const plan = planPublishAssets({ tag: opts.tag, repo: opts.repo, existingRelease, assets });
  io.log(
    existingRelease
      ? `[flint-release] publish: release ${opts.tag} already exists, uploading/refreshing assets only`
      : `[flint-release] publish: creating pre-release ${opts.tag}`,
  );
  for (const command of plan.commands) {
    assertOk(io.run(command), 'gh');
  }
  return { existingRelease, assets };
}

async function runMacosPhase(io, opts) {
  io.log(`[flint-release] macos: triggering ${'electron-macos-release.yml'} for ${opts.tag}`);
  assertOk(
    io.run(
      `gh workflow run electron-macos-release.yml --repo ${opts.repo} ` +
        `-f release_tag=${opts.tag} -f checkout_ref=main -f arch=both -f upload_to_release=true`,
    ),
    'gh workflow run',
  );
  io.log('[flint-release] macos: workflow dispatched; watch it with: gh run list --workflow=electron-macos-release.yml --limit 1');
}

async function runSitePhase(io, opts) {
  const workerPath = path.resolve(opts.siteDir, 'public/_worker.js');
  if (!io.fs.existsSync(workerPath)) {
    throw new Error(`_worker.js was not found at ${workerPath} (adjust --site-dir)`);
  }
  const source = io.fs.readFileSync(workerPath, 'utf8');
  const urls = opts.siteBaseUrl
    ? { windows: `${opts.siteBaseUrl.replace(/\/$/, '')}/dl/latest/win`, macos: `${opts.siteBaseUrl.replace(/\/$/, '')}/dl/latest/macos` }
    : {};
  const entry = buildReleaseFallbackEntry({
    tag: opts.tag,
    version: opts.version,
    channel: 'stable',
    urls,
  });
  const { source: updated, releases, replacedPrevious } = injectWorkerFallbackEntry(source, entry, {
    maxEntries: opts.maxFallbackEntries,
  });
  io.fs.writeFileSync(workerPath, updated, 'utf8');
  io.log(
    `[flint-release] site: ${opts.tag} fallback entry ${replacedPrevious ? 'replaced' : 'injected'} ` +
      `(${releases.length} entries kept, cap ${opts.maxFallbackEntries})`,
  );

  io.log(`[flint-release] site: running ${opts.deployScript}`);
  assertOk(io.run(`powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${opts.deployScript}"`), 'site deploy');

  if (opts.siteBaseUrl && io.fetchImpl) {
    const results = await verifySiteRoutes(io.fetchImpl, opts.siteBaseUrl, opts.siteProbeRoutes);
    results.forEach((result) => io.log(`[flint-release] site: probe ${result.url} -> ${result.status}`));
  } else {
    io.warn('[flint-release] site: HTTP probe skipped (no --site-base-url)');
  }
}

export const phaseRunners = {
  plan: runPlanPhase,
  bump: runBumpPhase,
  'build-win': runBuildWinPhase,
  stage: runStagePhase,
  publish: runPublishPhase,
  macos: runMacosPhase,
  site: runSitePhase,
};

export async function runReleasePhase(phase, opts, io = createDefaultIo()) {
  if (phase === 'all') {
    const results = {};
    for (const sub of ['plan', 'bump', 'build-win', 'stage', 'publish', 'macos', 'site']) {
      results[sub] = await phaseRunners[sub](io, { ...opts, phase: sub });
    }
    return results;
  }
  const runner = phaseRunners[phase];
  if (!runner) {
    throw new Error(`Unknown phase: ${phase}`);
  }
  return runner(io, opts);
}

export async function main(argv) {
  const opts = parseReleaseArgs(argv);
  if (opts.help) {
    console.log(RELEASE_USAGE);
    return 0;
  }
  if (opts.dryRun) {
    console.log(summarizePlan(buildExecutionPlan(opts.phase, opts, {}), { dryRun: true }));
    console.log('\nRe-run without --dry-run to execute this plan.');
    return 0;
  }
  await runReleasePhase(opts.phase, opts, createDefaultIo());
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`[flint-release] ${error.message || error}`);
      process.exitCode = 1;
    });
}
