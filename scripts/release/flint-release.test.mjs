import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
  compareVersions,
  extractBaselineCommit,
  extractStageArtifacts,
  extractWorkerReleases,
  formatSha256Sums,
  injectWorkerFallbackEntry,
  isPrerelease,
  parseNameStatusDiff,
  parseReleaseArgs,
  parseSha256SumOutput,
  planPublishAssets,
  releaseTagFor,
  RELEASE_PHASES,
  renderWorkerReleasesBlock,
  siteProbePlan,
  summarizePlan,
  verifyArtifactDigests,
  verifySiteRoutes,
} from './release-core.mjs';

import {
  phaseRunners,
  runReleasePhase,
} from './flint-release.mjs';

const BASE_OPTS = {
  phase: 'plan',
  version: '1.3.0',
  dryRun: false,
  allowDirty: false,
  skipCargoLock: false,
  sshHost: 'gpu05',
  remoteWorkdir: '/dev/shm/flint-wave5-work',
  distJson: 'dist/version.json',
  resultJson: 'dist/result.json',
  repo: 'YunMengXue42/flint',
  stagingRoot: '/tmp/staging',
  archiveRoots: ['/tmp/archive-a', '/tmp/archive-b'],
  siteDir: '/tmp/flint-site',
  deployScript: '/tmp/flint-site/deploy.ps1',
  siteBaseUrl: undefined,
  siteProbeRoutes: ['/', '/api/releases', '/dl/latest/win'],
  cargoXwinCommand: 'cargo xwin build --release --workspace',
  remoteBuildCommand: undefined,
  maxFallbackEntries: 5,
  tag: 'v1.3.0',
};

// ---------------------------------------------------------------------------
// Version math
// ---------------------------------------------------------------------------

test('compareVersions implements semver ordering including prereleases', () => {
  assert.equal(compareVersions('1.2.2', '1.2.2'), 0);
  assert.equal(compareVersions('1.2.3', '1.2.2'), 1);
  assert.equal(compareVersions('1.2.2', '1.3.0'), -1);
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
  assert.equal(compareVersions('1.2.2', '1.2.2-beta.1'), 1, 'release outranks prerelease');
  assert.equal(compareVersions('1.2.2-beta.1', '1.2.2'), -1);
  assert.equal(compareVersions('1.2.2-beta.2', '1.2.2-beta.1'), 1);
  assert.equal(compareVersions('1.2.2-alpha', '1.2.2-beta'), -1);
  assert.equal(compareVersions('1.2.2-1', '1.2.2-alpha'), -1, 'numeric identifiers sort below alphanumeric');
  assert.equal(compareVersions('1.2.2-alpha.1', '1.2.2-alpha'), 1, 'longer list outranks its prefix');
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1, 'numeric comparison is not lexicographic');
});

test('assertVersionStrictlyGreater rejects reused or downgraded release versions', () => {
  assert.equal(assertVersionStrictlyGreater('1.3.0', '1.2.1'), true);
  assert.throws(() => assertVersionStrictlyGreater('1.2.1', '1.2.1'), /strictly greater/);
  assert.throws(() => assertVersionStrictlyGreater('1.2.0', '1.2.1'), /strictly greater/);
  assert.throws(() => assertVersionStrictlyGreater('1.2.2', 'not-a-version'), /Invalid release version/);
  assert.equal(isPrerelease('1.2.2-beta.1'), true);
  assert.equal(isPrerelease('1.2.2'), false);
  assert.equal(releaseTagFor('1.2.2'), 'v1.2.2');
});

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

test('parseReleaseArgs accepts positional phase and option flags with defaults', () => {
  const parsed = parseReleaseArgs(['bump', '--version', '1.3.0']);
  assert.equal(parsed.phase, 'bump');
  assert.equal(parsed.version, '1.3.0');
  assert.equal(parsed.tag, 'v1.3.0', 'tag derives from the version');
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.sshHost, 'gpu05');
  assert.equal(parsed.remoteWorkdir, '/dev/shm/flint-wave5-work');
  assert.equal(parsed.repo, 'YunMengXue42/flint');
  assert.deepEqual(parsed.archiveRoots, ['E:\\Flint-Share', 'E:\\DevCache\\flint-releases']);
  assert.deepEqual(parsed.siteProbeRoutes, ['/', '/api/releases', '/dl/latest/win']);
  assert.equal(parsed.maxFallbackEntries, 5);
});

test('parseReleaseArgs honors overrides, --phase, and list options', () => {
  const parsed = parseReleaseArgs([
    '--phase', 'publish',
    '--version', '1.3.0',
    '--tag', 'v1.3.0-rc1',
    '--dry-run',
    '--allow-dirty',
    '--skip-cargo-lock',
    '--ssh-host', 'build02',
    '--remote-workdir', '/dev/shm/other',
    '--staging-root', 'D:\\stage',
    '--archive-roots', 'D:\\a, D:\\b',
    '--site-probe-routes', '/; /api/releases',
    '--max-fallback-entries', '3',
  ]);
  assert.equal(parsed.phase, 'publish');
  assert.equal(parsed.tag, 'v1.3.0-rc1');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.allowDirty, true);
  assert.equal(parsed.skipCargoLock, true);
  assert.equal(parsed.sshHost, 'build02');
  assert.equal(parsed.remoteWorkdir, '/dev/shm/other');
  assert.equal(parsed.stagingRoot, 'D:\\stage');
  assert.deepEqual(parsed.archiveRoots, ['D:\\a', 'D:\\b']);
  assert.deepEqual(parsed.siteProbeRoutes, ['/', '/api/releases']);
  assert.equal(parsed.maxFallbackEntries, 3);
});

test('parseReleaseArgs validates phase and version requirements strictly', () => {
  assert.throws(() => parseReleaseArgs([]), /Missing or unknown phase/);
  assert.throws(() => parseReleaseArgs(['explode']), /Missing or unknown phase/);
  assert.throws(() => parseReleaseArgs(['plan']), /requires --version/);
  assert.throws(() => parseReleaseArgs(['publish', '--version', '1.2']), /Invalid release version/);
  assert.throws(() => parseReleaseArgs(['--bogus']), /Unknown option/);
  assert.throws(() => parseReleaseArgs(['plan', '--version', '1.2.2', 'extra']), /Unexpected extra arguments/);
  assert.throws(() => parseReleaseArgs(['plan', '--version']), /Missing value/);
  // build-win and stage read their facts from the remote build, no version needed.
  assert.equal(parseReleaseArgs(['build-win']).phase, 'build-win');
  assert.equal(parseReleaseArgs(['stage']).phase, 'stage');
  assert.deepEqual(RELEASE_PHASES, ['plan', 'bump', 'build-win', 'stage', 'publish', 'macos', 'site', 'all']);
});

// ---------------------------------------------------------------------------
// Execution plan
// ---------------------------------------------------------------------------

test('buildExecutionPlan renders the plan phase with all four preflight checks', () => {
  const steps = buildExecutionPlan('plan', BASE_OPTS, { currentVersion: '1.2.1' });
  assert.deepEqual(steps.map((step) => step.id), ['plan.branch', 'plan.tree', 'plan.version', 'plan.tag']);
  assert.match(steps[2].description, /1\.2\.1 -> target 1\.3\.0/);
  assert.match(steps[3].command, /refs\/tags\/v1\.3\.0/);
});

test('buildExecutionPlan keeps bump zero-local-cargo by default and honors skip mode', () => {
  const remote = buildExecutionPlan('bump', BASE_OPTS);
  assert.equal(remote[0].kind, 'node');
  assert.match(remote[0].command, /set-build-version\.mjs --version 1\.3\.0 --remote-cargo-lock gpu05 --remote-workdir \/dev\/shm\/flint-wave5-work/);
  assert.match(remote[1].command, /verify-release-version-sync\.mjs --version 1\.3\.0/);

  const skipped = buildExecutionPlan('bump', { ...BASE_OPTS, skipCargoLock: true });
  assert.match(skipped[0].command, /--skip-cargo-lock/);
  assert.doesNotMatch(skipped[0].command, /remote-cargo-lock/);
});

test('buildExecutionPlan renders build-win, stage, publish, macos, and site commands', () => {
  const overlay = { files: ['src/a.ts', 'package.json'], deletions: ['old.txt'], warnings: [] };
  const win = buildExecutionPlan('build-win', BASE_OPTS, { baselineCommit: 'abc1234', overlay });
  assert.equal(win.length, 9);
  assert.match(win[0].command, /ssh "gpu05" 'cat \/dev\/shm\/flint-wave5-work\/dist\/version\.json'/);
  assert.match(win[1].command, /git diff --name-status abc1234 HEAD/);
  assert.match(win[2].description, /2 changed file\(s\), 1 deletion\(s\)/);
  assert.match(win[3].command, /tar -czf - -T/);
  assert.match(win[4].command, /sha256sum -c "__overlay__\/SHA256SUMS"/);
  assert.match(win[5].command, /xargs -r -d "\\n" rm -f --/);
  assert.match(win[6].command, /build-web-parallel\.mjs/);
  assert.match(win[6].command, /web-ui-next run build/);
  assert.match(win[6].command, /cargo xwin build --release --workspace/);
  assert.match(win[7].command, /electron-builder --win nsis portable --x64/);
  assert.match(win[8].command, /cat "\/dev\/shm\/flint-wave5-work\/dist\/result\.json"/);

  const stage = buildExecutionPlan('stage', BASE_OPTS, { artifactPaths: ['dist/Flint Setup 1.3.0.exe'] });
  assert.equal(stage.length, 6);
  assert.match(stage[4].description, /never killed/);
  assert.match(stage[5].description, /archive-a/);

  const publish = buildExecutionPlan('publish', BASE_OPTS, { existingRelease: true });
  assert.equal(publish.length, 4);
  assert.match(publish[2].description, /creation is skipped/);

  const macos = buildExecutionPlan('macos', BASE_OPTS);
  assert.match(macos[0].command, /gh workflow run electron-macos-release\.yml --repo YunMengXue42\/flint -f release_tag=v1\.3\.0 -f checkout_ref=main -f arch=both -f upload_to_release=true/);

  const site = buildExecutionPlan('site', BASE_OPTS);
  assert.equal(site.length, 5);
  assert.match(site[3].command, /deploy\.ps1/);

  const all = buildExecutionPlan('all', BASE_OPTS);
  const expected = ['plan', 'bump', 'build-win', 'stage', 'publish', 'macos', 'site']
    .map((phase) => buildExecutionPlan(phase, BASE_OPTS).length)
    .reduce((sum, count) => sum + count, 0);
  assert.equal(all.length, expected, 'all concatenates every phase in order');
});

test('summarizePlan renders commands and notes under a dry-run header', () => {
  const text = summarizePlan(buildExecutionPlan('bump', BASE_OPTS), { dryRun: true });
  assert.match(text, /DRY-RUN execution plan \(nothing will run\):/);
  assert.match(text, /\$ node scripts\/set-build-version\.mjs/);
  assert.doesNotMatch(text, /Execution plan:/);
});

// ---------------------------------------------------------------------------
// Overlay manifest
// ---------------------------------------------------------------------------

test('extractBaselineCommit reads the commit hash from dist/version.json', () => {
  assert.equal(extractBaselineCommit(JSON.stringify({ gitCommitFull: 'a'.repeat(40) })), 'a'.repeat(40));
  assert.equal(extractBaselineCommit(JSON.stringify({ commitHash: 'b'.repeat(40) })), 'b'.repeat(40));
  assert.equal(extractBaselineCommit(JSON.stringify({ commit: 'c'.repeat(40) })), 'c'.repeat(40));
  assert.equal(extractBaselineCommit(JSON.stringify({ gitCommit: 'd'.repeat(7) })), 'd'.repeat(7));
  assert.throws(() => extractBaselineCommit('{not json'), /not valid JSON/);
  assert.throws(() => extractBaselineCommit(JSON.stringify({ version: '1.2.2' })), /no usable commit hash/);
});

test('parseNameStatusDiff understands adds, edits, deletes, typechanges, and renames', () => {
  const { entries, invalid } = parseNameStatusDiff(
    ['M\tsrc/a.ts', 'A\tsrc/new.ts', 'D\tsrc/gone.ts', 'T\tlink.sh', 'R100\told-name.ts\tnew-name.ts', 'C90\tfrom.ts\tto.ts', '', 'U\tbroken'].join('\n'),
  );
  assert.deepEqual(entries.slice(0, 4), [
    { status: 'M', file: 'src/a.ts' },
    { status: 'A', file: 'src/new.ts' },
    { status: 'D', file: 'src/gone.ts' },
    { status: 'T', file: 'link.sh' },
  ]);
  assert.deepEqual(entries[4], { status: 'R', file: 'old-name.ts', file2: 'new-name.ts' });
  assert.deepEqual(entries[5], { status: 'C', file: 'from.ts', file2: 'to.ts' });
  assert.deepEqual(invalid, ['U\tbroken']);
});

test('buildOverlayManifest splits renames into a deletion plus an addition', () => {
  const overlay = buildOverlayManifest([
    { status: 'M', file: 'src/a.ts' },
    { status: 'D', file: 'src/gone.ts' },
    { status: 'R100', file: 'old-name.ts', file2: 'new-name.ts' },
  ]);
  assert.deepEqual(overlay.files, ['new-name.ts', 'src/a.ts']);
  assert.deepEqual(overlay.deletions, ['old-name.ts', 'src/gone.ts']);
  assert.deepEqual(overlay.warnings, []);
});

test('buildOverlayManifest rejects unsafe paths and resolves delete-then-recreate conflicts', () => {
  const overlay = buildOverlayManifest([
    { status: 'A', file: '../escape.txt' },
    { status: 'A', file: '/absolute.txt' },
    { status: 'A', file: 'C:\\windows.txt' },
    { status: 'A', file: 'back\\slash.ts' },
    { status: 'D', file: 'resurrected.txt' },
    { status: 'A', file: 'resurrected.txt' },
  ]);
  assert.deepEqual(overlay.files, ['resurrected.txt'], 'the tar wins when a path is deleted and re-added');
  assert.deepEqual(overlay.deletions, []);
  assert.equal(overlay.warnings.length, 4, 'every unsafe path is reported');
});

test('overlay and digest command builders produce the documented remote contract', () => {
  const push = buildOverlayPushCommand({ sshHost: 'gpu05', remoteWorkdir: '/dev/shm/flint-wave5-work', listPath: '/tmp/list.txt' });
  assert.match(push, /tar -czf - -T "\/tmp\/list\.txt" \| ssh "gpu05" 'mkdir -p "\/dev\/shm\/flint-wave5-work" && tar -xzf - -C "\/dev\/shm\/flint-wave5-work"'/);
  const deletions = buildApplyDeletionsCommand({ sshHost: 'gpu05', remoteWorkdir: '/dev/shm/flint-wave5-work' });
  assert.match(deletions, /tr -d "\\r" < "__overlay__\/deletions\.txt" \| xargs -r -d "\\n" rm -f --/);
  const sha = buildRemoteSha256Command({ sshHost: 'gpu05', paths: ['dist/Flint Setup.exe', 'dist/win-unpacked.tar.gz'] });
  assert.match(sha, /ssh "gpu05" 'sha256sum -- "dist\/Flint Setup\.exe" "dist\/win-unpacked\.tar\.gz"'/);
  assert.throws(() => buildRemoteSha256Command({ sshHost: 'gpu05', paths: [] }), /at least one artifact path/);
  assert.throws(() => buildRemoteSha256Command({ sshHost: 'gpu05', paths: ['a"b'] }), /Unsafe remote artifact path/);
  const build = buildRemoteBuildCommand({ sshHost: 'gpu05', remoteWorkdir: '/dev/shm/flint-wave5-work' });
  assert.match(build, /ssh "gpu05" '/);
  assert.match(build, /node scripts\/build-web-parallel\.mjs/);
  assert.match(build, /pnpm --dir src\/web-ui-next run build/);
  assert.match(build, /pnpm --dir src\/apps\/electron run build/);
  assert.match(build, /cargo xwin build --release --workspace/);
  assert.match(build, /wait \$p1 \|\| rc=1/);
  assert.match(build, /electron-builder --win nsis portable --x64/);
  const innerScript = build.slice(build.indexOf("'") + 1, build.lastIndexOf("'"));
  assert.doesNotMatch(innerScript, /'/, 'the remote script stays free of single quotes so ssh wrapping is safe');
});

// ---------------------------------------------------------------------------
// Digest checklists
// ---------------------------------------------------------------------------

test('sha256 checklists round-trip and verify on both ends', () => {
  const entries = [
    { path: 'dist/Flint Setup 1.3.0.exe', sha256: 'A'.repeat(64) },
    { path: 'dist/portable.exe', sha256: 'b'.repeat(64) },
  ];
  const checklist = formatSha256Sums(entries);
  assert.equal(checklist, `${'a'.repeat(64)}  dist/Flint Setup 1.3.0.exe\n${'b'.repeat(64)}  dist/portable.exe\n`);
  assert.deepEqual(
    [...parseSha256SumOutput(checklist).entries()],
    [['dist/Flint Setup 1.3.0.exe', 'a'.repeat(64)], ['dist/portable.exe', 'b'.repeat(64)]],
  );
  assert.equal(verifyArtifactDigests(entries, checklist).ok, true);

  const tampered = checklist.replace('b'.repeat(64), 'c'.repeat(64));
  const verification = verifyArtifactDigests(entries, tampered);
  assert.equal(verification.ok, false);
  assert.deepEqual(verification.mismatches, [{ path: 'dist/portable.exe', expected: 'b'.repeat(64), actual: 'c'.repeat(64) }]);

  const missing = verifyArtifactDigests(entries, `${'a'.repeat(64)}  dist/Flint Setup 1.3.0.exe\n`);
  assert.equal(missing.ok, false);
  assert.equal(missing.mismatches[0].actual, null);
  assert.throws(() => parseSha256SumOutput('not-a-digest-line'), /Unrecognized sha256sum output/);
});

// ---------------------------------------------------------------------------
// Artifacts & staging
// ---------------------------------------------------------------------------

test('extractStageArtifacts reads tolerant manifest shapes and filters unsafe paths', () => {
  const fromArray = extractStageArtifacts(JSON.stringify({
    version: '1.3.0',
    commit: 'a'.repeat(40),
    artifacts: [
      { path: 'dist/Flint Setup 1.3.0.exe', sha256: 'a'.repeat(64) },
      'dist/portable.exe',
    ],
  }));
  assert.equal(fromArray.version, '1.3.0');
  assert.deepEqual(fromArray.artifacts, [
    { path: 'dist/Flint Setup 1.3.0.exe', sha256: 'a'.repeat(64) },
    { path: 'dist/portable.exe', sha256: undefined },
  ]);

  const fromNames = extractStageArtifacts(JSON.stringify({
    setupExe: 'dist/setup.exe',
    portableExe: 'dist/portable.exe',
    winUnpackedTar: 'dist/win-unpacked.tar.gz',
  }));
  assert.equal(fromNames.artifacts.length, 3);

  assert.throws(() => extractStageArtifacts('nope'), /not valid JSON/);
  assert.throws(() => extractStageArtifacts(JSON.stringify({ version: '1.3.0' })), /lists no downloadable artifacts/);
  const filtered = extractStageArtifacts(JSON.stringify({ artifacts: [{ path: '../escape.exe' }, { path: 'ok.exe' }] }));
  assert.deepEqual(filtered.artifacts, [{ path: 'ok.exe', sha256: undefined }]);
});

test('atomicStagePlan describes the never-kill atomic rename contract', () => {
  const plan = atomicStagePlan('E:\\stage\\Flint Setup 1.3.0.exe');
  assert.equal(plan.tmpPath, 'E:\\stage\\Flint Setup 1.3.0.exe.flint-stage-tmp');
  assert.match(plan.description, /atomic/);
  assert.match(plan.description, /never killed/);
});

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

test('planPublishAssets creates once and uploads idempotently', () => {
  const fresh = planPublishAssets({
    tag: 'v1.3.0',
    repo: 'YunMengXue42/flint',
    existingRelease: false,
    assets: ['Flint Setup 1.3.0.exe', 'portable.exe', 'SHA256SUMS.txt'],
  });
  assert.equal(fresh.create, true);
  assert.equal(fresh.commands.length, 2);
  assert.match(fresh.commands[0], /gh release create v1\.3\.0 --repo YunMengXue42\/flint --target main --prerelease/);
  assert.match(fresh.commands[1], /gh release upload v1\.3\.0 --repo YunMengXue42\/flint --clobber Flint Setup 1\.3\.0\.exe portable\.exe SHA256SUMS\.txt/);

  const existing = planPublishAssets({
    tag: 'v1.3.0',
    repo: 'YunMengXue42/flint',
    existingRelease: true,
    assets: ['SHA256SUMS.txt'],
  });
  assert.equal(existing.create, false);
  assert.equal(existing.commands.length, 1);
  assert.match(existing.commands[0], /gh release upload/);

  assert.throws(() => planPublishAssets({ tag: 'v1.3.0', repo: 'r', existingRelease: false, assets: [] }), /at least one asset/);
});

// ---------------------------------------------------------------------------
// Site fallback entry
// ---------------------------------------------------------------------------

const WORKER_WITH_BLOCK = `export default {
  async fetch(request) {
    return Response.json(RELEASES);
  }
};
// flint-releases:start
[
  {
    "tag": "v1.2.1",
    "version": "1.2.1",
    "channel": "stable",
    "prerelease": false,
    "publishedAt": "2026-12-01T00:00:00.000Z",
    "urls": {}
  }
]
// flint-releases:end
`;

test('injectWorkerFallbackEntry unshifts, replaces, and caps the fallback list', () => {
  const entry = buildReleaseFallbackEntry({
    tag: 'v1.3.0',
    version: '1.3.0',
    publishedAt: '2026-12-18T00:00:00.000Z',
    urls: { windows: 'https://example.com/dl/latest/win' },
  });
  const { source, releases, replacedPrevious } = injectWorkerFallbackEntry(WORKER_WITH_BLOCK, entry);
  assert.equal(replacedPrevious, false);
  assert.equal(releases.length, 2);
  assert.equal(releases[0].tag, 'v1.3.0');
  assert.equal(extractWorkerReleases(source)[0].tag, 'v1.3.0', 'the updated source parses back');
  assert.match(source, /v1\.2\.1/, 'the previous entry survives');

  const reparsed = extractWorkerReleases(source);
  const again = injectWorkerFallbackEntry(source, { ...entry, publishedAt: '2026-12-19T00:00:00.000Z' });
  assert.equal(again.replacedPrevious, true);
  assert.equal(again.releases.length, 2, 'the same tag is replaced, not duplicated');
  assert.equal(extractWorkerReleases(again.source)[0].publishedAt, '2026-12-19T00:00:00.000Z');

  const capped = again.source;
  for (let i = 10; i >= 0; i -= 1) {
    const step = injectWorkerFallbackEntry(capped, buildReleaseFallbackEntry({ tag: `v1.0.${i}`, version: `1.0.${i}` }), { maxEntries: 3 });
    assert.equal(extractWorkerReleases(step.source).length <= 3, true);
  }

  const rendered = renderWorkerReleasesBlock([entry]);
  assert.equal(extractWorkerReleases(`${rendered}\n`)[0].tag, 'v1.3.0');
});

test('worker injection fails loudly instead of hand-splicing malformed blocks', () => {
  assert.throws(
    () => injectWorkerFallbackEntry('export default {};\n', buildReleaseFallbackEntry({ tag: 'v1.3.0', version: '1.3.0' })),
    /flint-releases:start/,
  );
  assert.throws(
    () => injectWorkerFallbackEntry('// flint-releases:start\nnot json\n// flint-releases:end\n', buildReleaseFallbackEntry({ tag: 'v1.3.0', version: '1.3.0' })),
    /not valid JSON/,
  );
  assert.throws(
    () => injectWorkerFallbackEntry('// flint-releases:start\n{"tag":1}\n// flint-releases:end\n', buildReleaseFallbackEntry({ tag: 'v1.3.0', version: '1.3.0' })),
    /JSON array/,
  );
  assert.throws(() => buildReleaseFallbackEntry({ tag: '1.3.0', version: '1.3.0' }), /requires a tag like v/);
  assert.throws(() => buildReleaseFallbackEntry({ tag: 'v1.3.0', version: '1.3' }), /Invalid release version/);
});

// ---------------------------------------------------------------------------
// Site probe
// ---------------------------------------------------------------------------

test('siteProbePlan normalizes routes and verifySiteRoutes fails on any non-2xx', async () => {
  const probes = siteProbePlan('https://example.com/', ['/', '/api/releases', 'dl/latest/win']);
  assert.deepEqual(probes.map((probe) => probe.url), [
    'https://example.com/',
    'https://example.com/api/releases',
    'https://example.com/dl/latest/win',
  ]);
  assert.throws(() => siteProbePlan('ftp://x', ['/']), /absolute http\(s\)/);

  const ok = await verifySiteRoutes(async () => ({ status: 200 }), 'https://example.com', ['/', '/api/releases']);
  assert.equal(ok.length, 2);
  await assert.rejects(
    () =>
      verifySiteRoutes(
        async (url) => ({ status: url.includes('api') ? 500 : 200 }),
        'https://example.com',
        ['/', '/api/releases'],
      ),
    /1\/2 route\(s\): https:\/\/example\.com\/api\/releases -> 500/,
  );
});

// ---------------------------------------------------------------------------
// Phase orchestration with injected io
// ---------------------------------------------------------------------------

function fakeIo(overrides = {}) {
  const recorded = { run: [], runGit: [], warnings: [], logs: [] };
  const io = {
    run: () => ({ status: 0, stdout: '', stderr: '' }),
    runGit: () => ({ status: 0, stdout: '', stderr: '' }),
    hashFile: async () => '0'.repeat(64),
    fetchImpl: async () => ({ status: 200 }),
    log: (...parts) => recorded.logs.push(parts.join(' ')),
    warn: (...parts) => recorded.warnings.push(parts.join(' ')),
    fs,
    tmpdir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'flint-release-test-')),
    repoRoot: '/fake/repo',
    ...overrides,
  };
  // Overrides may replace the handlers, but every call is still recorded so
  // tests can assert on the executed command sequence.
  const baseRun = io.run;
  const baseRunGit = io.runGit;
  io.run = (command, options) => {
    recorded.run.push({ command, options });
    return baseRun(command, options);
  };
  io.runGit = (args, options) => {
    recorded.runGit.push({ args, options });
    return baseRunGit(args, options);
  };
  return { io, recorded };
}

test('runPlanPhase enforces main, clean tree, increasing version, and unused tag', async () => {
  const { io, recorded } = fakeIo({
    runGit: (args) => {
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'ls-remote') return { status: 0, stdout: '', stderr: '' };
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    },
    fs: {
      readFileSync: (file) => {
        assert.equal(file, path.join('/fake/repo', 'package.json'));
        return JSON.stringify({ version: '1.2.1' });
      },
      existsSync: () => true,
    },
  });
  const result = await phaseRunners.plan(io, { ...BASE_OPTS });
  assert.equal(result.branch, 'main');
  assert.equal(result.currentVersion, '1.2.1');
  assert.equal(recorded.runGit.length, 3);

  const notMain = fakeIo({ runGit: (args) => (args[0] === 'rev-parse' ? { status: 0, stdout: 'feature/x\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
  await assert.rejects( phaseRunners.plan(notMain.io, { ...BASE_OPTS }), /Releases run from main only/);

  const dirty = fakeIo({
    runGit: (args) => (args[0] === 'rev-parse' ? { status: 0, stdout: 'main\n', stderr: '' } : { status: 0, stdout: 'M src/a.ts\n', stderr: '' }),
    fs: { readFileSync: () => JSON.stringify({ version: '1.2.1' }), existsSync: () => true },
  });
  await assert.rejects( phaseRunners.plan(dirty.io, { ...BASE_OPTS }), /working tree is dirty/);
  const dirtyAllowed = fakeIo({
    runGit: (args) => {
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'status') return { status: 0, stdout: 'M src/a.ts\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
    fs: { readFileSync: () => JSON.stringify({ version: '1.2.1' }), existsSync: () => true },
  });
  await phaseRunners.plan(dirtyAllowed.io, { ...BASE_OPTS, allowDirty: true });
  assert.match(dirtyAllowed.recorded.warnings.join('\n'), /--allow-dirty/);

  const staleVersion = fakeIo({
    runGit: (args) => (args[0] === 'rev-parse' ? { status: 0, stdout: 'main\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
    fs: { readFileSync: () => JSON.stringify({ version: '1.3.0' }), existsSync: () => true },
  });
  await assert.rejects( phaseRunners.plan(staleVersion.io, { ...BASE_OPTS }), /strictly greater/);

  const reusedTag = fakeIo({
    runGit: (args) => {
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: 'refs/tags/v1.3.0\n', stderr: '' };
    },
    fs: { readFileSync: () => JSON.stringify({ version: '1.2.1' }), existsSync: () => true },
  });
  await assert.rejects( phaseRunners.plan(reusedTag.io, { ...BASE_OPTS }), /must never be reused/);
});

test('runBumpPhase routes the lock refresh through the remote host by default', async () => {
  const { io, recorded } = fakeIo();
  await phaseRunners.bump(io, { ...BASE_OPTS, phase: 'bump' });
  assert.deepEqual(recorded.run.map((entry) => entry.command), [
    'node scripts/set-build-version.mjs --version 1.3.0 --remote-cargo-lock gpu05 --remote-workdir /dev/shm/flint-wave5-work',
    'node scripts/verify-release-version-sync.mjs --version 1.3.0',
  ]);

  const skipped = fakeIo();
  await phaseRunners.bump(skipped.io, { ...BASE_OPTS, phase: 'bump', skipCargoLock: true });
  assert.match(skipped.recorded.run[0].command, /--skip-cargo-lock/);

  const failing = fakeIo({ run: () => ({ status: 1, stdout: '', stderr: 'version files disagree' }) });
  await assert.rejects( phaseRunners.bump(failing.io, { ...BASE_OPTS, phase: 'bump' }), /failed with exit code 1[\s\S]*version files disagree/);
});

const BASELINE_COMMIT = 'a'.repeat(40);

function buildWinIo(recorded, { resultVersion = '1.3.0' } = {}) {
  return fakeIo({
    run: (command) => {
      if (command.includes('dist/version.json')) {
        return { status: 0, stdout: JSON.stringify({ version: '1.2.1', gitCommitFull: BASELINE_COMMIT }), stderr: '' };
      }
      if (command.includes('dist/result.json')) {
        return { status: 0, stdout: JSON.stringify({ version: resultVersion, artifacts: [] }), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    runGit: (args) => {
      if (args[0] === 'cat-file') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'diff') {
        return { status: 0, stdout: ['M\tsrc/a.ts', 'A\tsrc/new.ts', 'D\tsrc/gone.ts', 'R100\told.ts\trenamed.ts'].join('\n'), stderr: '' };
      }
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    },
    hashFile: async (file) => crypto.createHash('sha256').update(path.basename(file)).digest('hex'),
  });
}

test('runBuildWinPhase pushes the overlay, verifies digests, applies deletions, and builds', async () => {
  const { io, recorded } = buildWinIo();
  const result = await phaseRunners['build-win'](io, { ...BASE_OPTS, phase: 'build-win' });
  assert.equal(result.baselineCommit, BASELINE_COMMIT);
  assert.deepEqual(result.overlay.files, ['renamed.ts', 'src/a.ts', 'src/new.ts']);
  assert.deepEqual(result.overlay.deletions, ['old.ts', 'src/gone.ts']);

  const commands = recorded.run.map((entry) => entry.command);
  assert.equal(commands.length, 6, 'baseline probe, overlay push, sha verify, deletions, build, result pull');
  assert.match(commands[0], /ssh "gpu05" 'cat "\/dev\/shm\/flint-wave5-work\/dist\/version\.json"'/);
  assert.match(commands[1], /tar -czf - -T "\S+overlay-files\.txt" \| ssh "gpu05"/);
  assert.match(commands[2], /sha256sum -c "__overlay__\/SHA256SUMS"/);
  assert.match(commands[3], /xargs -r -d "\\n" rm -f --/);
  assert.match(commands[4], /node scripts\/build-web-parallel\.mjs/);
  assert.match(commands[4], /electron-builder --win nsis portable --x64/);
  assert.match(commands[5], /cat "\/dev\/shm\/flint-wave5-work\/dist\/result\.json"/);
});

test('runBuildWinPhase refuses a version drift and a missing baseline commit', async () => {
  const drifted = buildWinIo(null, { resultVersion: '1.2.9' });
  await assert.rejects(
    () => phaseRunners['build-win'](drifted.io, { ...BASE_OPTS, phase: 'build-win' }),
    /produced version 1\.2\.9, expected 1\.3\.0/,
  );

  const missingCommit = fakeIo({
    run: (command) => (command.includes('dist/version.json')
      ? { status: 0, stdout: JSON.stringify({ gitCommitFull: BASELINE_COMMIT }), stderr: '' }
      : { status: 0, stdout: '', stderr: '' }),
    runGit: (args) => (args[0] === 'cat-file' ? { status: 1, stdout: '', stderr: 'not a commit' } : { status: 0, stdout: '', stderr: '' }),
  });
  await assert.rejects(
    () => phaseRunners['build-win'](missingCommit.io, { ...BASE_OPTS, phase: 'build-win' }),
    /not present locally[\s\S]*git fetch/,
  );
});

test('runStagePhase downloads, verifies on both ends, stages atomically, and archives', async () => {
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-stage-root-'));
  const archiveA = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-stage-a-'));
  const archiveB = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-stage-b-'));
  const artifacts = [
    { path: 'dist/Flint Setup 1.3.0.exe', sha256: undefined },
    { path: 'dist/flint-portable.exe', sha256: undefined },
    { path: 'dist/win-unpacked.tar.gz', sha256: undefined },
  ];
  try {
    const { io, recorded } = fakeIo({
      run: (command) => {
        if (command.includes('dist/result.json')) {
          return { status: 0, stdout: JSON.stringify({ version: '1.3.0', artifacts }), stderr: '' };
        }
        if (command.includes('sha256sum')) {
          const digestText = artifacts
            .map((artifact) => `${digestOf(`DATA-${path.posix.basename(artifact.path)}`)}  ${artifact.path}`)
            .join('\n');
          return { status: 0, stdout: `${digestText}\n`, stderr: '' };
        }
        if (command.startsWith('scp')) {
          const target = /"([^"]+)"\s*$/.exec(command)[1];
          const name = path.basename(target);
          fs.writeFileSync(target, `DATA-${name}`, 'utf8');
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
      hashFile: async (file) => digestOf(`DATA-${path.basename(file)}`),
    });
    const result = await phaseRunners.stage(io, {
      ...BASE_OPTS,
      phase: 'stage',
      stagingRoot,
      archiveRoots: [archiveA, archiveB],
    });
    assert.deepEqual(result.staged, ['Flint Setup 1.3.0.exe', 'flint-portable.exe', 'win-unpacked.tar.gz']);
    for (const name of result.staged) {
      assert.equal(fs.existsSync(path.join(stagingRoot, name)), true, name);
    }
    const sums = fs.readFileSync(path.join(stagingRoot, 'SHA256SUMS.txt'), 'utf8');
    assert.match(sums, new RegExp(`${digestOf('DATA-Flint Setup 1.3.0.exe')}  Flint Setup 1.3.0.exe`));
    for (const archiveRoot of [archiveA, archiveB]) {
      assert.equal(fs.existsSync(path.join(archiveRoot, 'SHA256SUMS.txt')), true);
      assert.equal(fs.existsSync(path.join(archiveRoot, 'flint-portable.exe')), true);
    }
    assert.equal(recorded.run.filter((entry) => entry.command.startsWith('scp')).length, 3);
    assert.match(recorded.run[1].command, /sha256sum -- "dist\/Flint Setup 1\.3\.0\.exe"/);
  } finally {
    for (const dir of [stagingRoot, archiveA, archiveB]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const mismatched = fakeIo({
    run: (command) => {
      if (command.includes('dist/result.json')) {
        return { status: 0, stdout: JSON.stringify({ version: '1.3.0', artifacts: [{ path: 'dist/bad.exe', sha256: 'e'.repeat(64) }] }), stderr: '' };
      }
      if (command.includes('sha256sum')) {
        return { status: 0, stdout: `${'e'.repeat(64)}  dist/bad.exe\n`, stderr: '' };
      }
      if (command.startsWith('scp')) {
        const target = /"([^"]+)"\s*$/.exec(command)[1];
        fs.writeFileSync(target, 'CORRUPT', 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    hashFile: async () => '0'.repeat(64),
  });
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-stage-bad-'));
  try {
    await assert.rejects(
      () => phaseRunners.stage(mismatched.io, { ...BASE_OPTS, phase: 'stage', stagingRoot: badRoot, archiveRoots: [] }),
      /Digest mismatch[\s\S]*Staging aborted/,
    );
    assert.equal(fs.existsSync(path.join(badRoot, 'bad.exe')), false, 'nothing is staged after a digest mismatch');
  } finally {
    fs.rmSync(badRoot, { recursive: true, force: true });
  }
});

function digestOf(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

test('runPublishPhase creates once and re-uploads idempotently', async () => {
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-publish-'));
  try {
    fs.writeFileSync(path.join(stagingRoot, 'Flint Setup 1.3.0.exe'), 'x', 'utf8');
    fs.writeFileSync(path.join(stagingRoot, 'SHA256SUMS.txt'), 'x', 'utf8');
    fs.writeFileSync(path.join(stagingRoot, 'unrelated.txt'), 'x', 'utf8');

    const fresh = fakeIo({
      run: (command) => (command.startsWith('gh release view')
        ? { status: 1, stdout: '', stderr: 'release not found' }
        : { status: 0, stdout: '', stderr: '' }),
    });
    await phaseRunners.publish(fresh.io, { ...BASE_OPTS, phase: 'publish', stagingRoot });
    const commands = fresh.recorded.run.map((entry) => entry.command);
    assert.equal(commands.length, 3, 'release view + create + upload');
    assert.match(commands[0], /gh release view v1\.3\.0 --repo YunMengXue42\/flint/);
    assert.match(commands[1], /gh release create v1\.3\.0 --repo YunMengXue42\/flint --target main --prerelease --title "Flint 1\.3\.0" --generate-notes/);
    assert.match(commands[2], /gh release upload v1\.3\.0 --repo YunMengXue42\/flint --clobber Flint Setup 1\.3\.0\.exe SHA256SUMS\.txt/);

    const existing = fakeIo({
      run: (command) => (command.startsWith('gh release view')
        ? { status: 0, stdout: 'release', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }),
    });
    await phaseRunners.publish(existing.io, { ...BASE_OPTS, phase: 'publish', stagingRoot });
    assert.equal(existing.recorded.run.length, 2, 'release view + upload only');
    assert.match(existing.recorded.run[1].command, /gh release upload/);
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }

  const empty = fakeIo({ run: () => ({ status: 1, stdout: '', stderr: '' }) });
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-publish-empty-'));
  try {
    await assert.rejects(
      () => phaseRunners.publish(empty.io, { ...BASE_OPTS, phase: 'publish', stagingRoot: emptyRoot }),
      /No Windows artifacts found/,
    );
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('runMacosPhase dispatches the workflow with the documented inputs', async () => {
  const { io, recorded } = fakeIo();
  await phaseRunners.macos(io, { ...BASE_OPTS, phase: 'macos' });
  assert.equal(recorded.run.length, 1);
  assert.equal(
    recorded.run[0].command,
    'gh workflow run electron-macos-release.yml --repo YunMengXue42/flint -f release_tag=v1.3.0 -f checkout_ref=main -f arch=both -f upload_to_release=true',
  );
});

test('runSitePhase injects the fallback entry, deploys, and probes the routes', async () => {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-site-'));
  try {
    fs.mkdirSync(path.join(siteDir, 'public'), { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'public', '_worker.js'), WORKER_WITH_BLOCK, 'utf8');
    const { io, recorded } = fakeIo({
      fetchImpl: async (url) => ({ status: url.endsWith('/api/releases') ? 200 : 200 }),
    });
    await phaseRunners.site(io, {
      ...BASE_OPTS,
      phase: 'site',
      siteDir,
      deployScript: path.join(siteDir, 'deploy.ps1'),
      siteBaseUrl: 'https://example.com',
    });
    const updated = fs.readFileSync(path.join(siteDir, 'public', '_worker.js'), 'utf8');
    const releases = extractWorkerReleases(updated);
    assert.equal(releases[0].tag, 'v1.3.0');
    assert.equal(releases[0].urls.windows, 'https://example.com/dl/latest/win');
    assert.equal(releases.length, 2);
    const deployCommand = recorded.run.map((entry) => entry.command).find((command) => command.includes('deploy.ps1'));
    assert.match(deployCommand, /powershell\.exe -NoProfile -ExecutionPolicy Bypass -File/);
    assert.match(recorded.logs.join('\n'), /probe https:\/\/example\.com\/api\/releases -> 200/);

    const failingProbe = fakeIo({ fetchImpl: async () => ({ status: 503 }) });
    await assert.rejects(
      () => phaseRunners.site(failingProbe.io, {
        ...BASE_OPTS,
        phase: 'site',
        siteDir,
        deployScript: path.join(siteDir, 'deploy.ps1'),
        siteBaseUrl: 'https://example.com',
      }),
      /Site probe failed/,
    );
  } finally {
    fs.rmSync(siteDir, { recursive: true, force: true });
  }
});

test('runReleasePhase rejects unknown phases', async () => {
  await assert.rejects(runReleasePhase('nope', BASE_OPTS, fakeIo().io), /Unknown phase/);
});

test('runReleasePhase all executes all seven phases in order instead of throwing Unknown phase', async () => {
  const executed = [];
  const saved = { ...phaseRunners };
  try {
    for (const sub of ['plan', 'bump', 'build-win', 'stage', 'publish', 'macos', 'site']) {
      phaseRunners[sub] = async (_io, opts) => {
        executed.push(`${sub}:${opts.phase}`);
        return sub;
      };
    }
    const results = await runReleasePhase('all', { ...BASE_OPTS, phase: 'all' }, fakeIo().io);
    assert.deepEqual(executed, [
      'plan:plan',
      'bump:bump',
      'build-win:build-win',
      'stage:stage',
      'publish:publish',
      'macos:macos',
      'site:site',
    ]);
    assert.equal(results.site, 'site');
  } finally {
    Object.assign(phaseRunners, saved);
  }
});

test('parseReleaseArgs validates sshHost, remoteWorkdir, tag, repo, and rejects shell metacharacters in remote paths', () => {
  assert.throws(() => parseReleaseArgs(['bump', '--version', '1.3.0', '--ssh-host', 'gpu05; rm -rf /']), /Invalid --ssh-host/);
  assert.throws(() => parseReleaseArgs(['bump', '--version', '1.3.0', '--remote-workdir', '/tmp/a$(id)']), /Invalid --remote-workdir/);
  assert.throws(() => parseReleaseArgs(['bump', '--version', '1.3.0', '--remote-workdir', '/tmp/../etc']), /Invalid --remote-workdir/);
  assert.throws(() => parseReleaseArgs(['publish', '--version', '1.3.0', '--tag', 'v1.3.0;evil']), /Invalid --tag/);
  assert.throws(() => parseReleaseArgs(['publish', '--version', '1.3.0', '--repo', 'bad repo']), /Invalid --repo/);
  assert.throws(() => buildRemoteSha256Command({ sshHost: 'gpu05', paths: ['dist/$(whoami).exe'] }), /Unsafe remote artifact path/);
  assert.throws(() => buildRemoteSha256Command({ sshHost: 'gpu05', paths: ['dist/`id`.exe'] }), /Unsafe remote artifact path/);
});
