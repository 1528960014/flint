// Pure release logic for scripts/release/flint-release.mjs: version math,
// argument parsing, execution planning, overlay manifests, digest checklists
// and the structured _worker.js fallback injection. No side effects happen in
// this module — everything takes parsed input and returns data, so the whole
// release pipeline is unit-testable without git/ssh/gh/network access.

export const RELEASE_PHASES = ['plan', 'bump', 'build-win', 'stage', 'publish', 'macos', 'site', 'all'];

export const DEFAULT_SSH_HOST = 'gpu05';
export const DEFAULT_REMOTE_WORKDIR = '/dev/shm/flint-wave5-work';
export const DEFAULT_DIST_JSON = 'dist/version.json';
export const DEFAULT_RESULT_JSON = 'dist/result.json';
export const DEFAULT_STAGING_ROOT = 'E:\\Flint-Desktop-Preview\\_electron-staged';
export const DEFAULT_ARCHIVE_ROOTS = ['E:\\Flint-Share', 'E:\\DevCache\\flint-releases'];
export const DEFAULT_GITHUB_REPO = 'YunMengXue42/flint';
export const DEFAULT_MACOS_WORKFLOW = 'electron-macos-release.yml';
export const DEFAULT_CARGO_XWIN_COMMAND = 'cargo xwin build --release --workspace';
export const DEFAULT_SITE_PROBE_ROUTES = ['/', '/api/releases', '/dl/latest/win'];
export const DEFAULT_MAX_FALLBACK_ENTRIES = 5;
export const DEFAULT_SITE_DIR = '../flint-site';
export const DEFAULT_DEPLOY_SCRIPT = 'deploy.ps1';

const VERSION_PATTERN = /^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

// Phases that cannot run without an explicit target version.
export const PHASES_REQUIRING_VERSION = new Set(['plan', 'bump', 'publish', 'macos', 'site', 'all']);

export const RELEASE_USAGE = `Usage: node scripts/release/flint-release.mjs <phase> [options]

Phases:
  plan       Preflight: clean main branch, strictly increasing version, unused tag.
  bump       set-build-version.mjs + remote Cargo.lock sync + version sync check.
  build-win  Incremental overlay push to the remote hot-cache checkout, 4-way
             parallel build, electron-builder NSIS/portable, artifact digests.
  stage      Pull artifacts back, verify digests on both ends, atomically stage
             them (never kills a running Flint process), archive + SHA256SUMS.
  publish    GitHub pre-release via gh (idempotent: create once, upload/clobber).
  macos      Trigger the electron-macos-release workflow (arch=both).
  site       Structured _worker.js latest-release fallback update + deploy + HTTP probe.
  all        Every phase above, in order.

Options:
  --version <x.y.z>            Target release version (required by most phases).
  --tag <vX.Y.Z>               Release tag (default: v<version>).
  --dry-run                    Print the full execution plan without side effects.
  --allow-dirty                Let plan/bump run on a dirty tree (build machines).
  --ssh-host <host>            Remote build host (default: ${DEFAULT_SSH_HOST}).
  --remote-workdir <dir>       Remote checkout (default: ${DEFAULT_REMOTE_WORKDIR}).
  --skip-cargo-lock            bump: leave Cargo.lock untouched (no cargo anywhere).
  --repo <owner/name>          GitHub repository (default: ${DEFAULT_GITHUB_REPO}).
  --staging-root <dir>         Windows staging directory (default: ${DEFAULT_STAGING_ROOT}).
  --archive-roots <a,b,...>    Extra archive directories (default: ${DEFAULT_ARCHIVE_ROOTS.join(',')}.
  --site-dir <dir>             flint-site checkout holding public/_worker.js (default: ${DEFAULT_SITE_DIR}).
  --deploy-script <file>       Site deploy script (default: <site-dir>/${DEFAULT_DEPLOY_SCRIPT}).
  --site-base-url <url>        Base URL for the post-deploy HTTP probe.
  --site-probe-routes <a;b;c>  Routes to probe (default: ${DEFAULT_SITE_PROBE_ROUTES.join(';')}).
  --cargo-xwin-command <cmd>   Rust segment of the remote 4-way build
                               (default: ${DEFAULT_CARGO_XWIN_COMMAND}).
  --remote-build-command <cmd> Fully override the remote build script.
  --help                       Show this help.`;

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

export function assertValidVersion(version) {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
}

export function isPrerelease(version) {
  assertValidVersion(version);
  return version.includes('-');
}

export function parseVersion(version) {
  assertValidVersion(version);
  const match = VERSION_PATTERN.exec(version);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

// Semantic-version ordering, including prerelease rules: a release outranks
// its prereleases, numeric identifiers compare numerically and sort below
// alphanumeric ones, and a longer identifier list outranks its prefix.
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) {
      return pa[key] < pb[key] ? -1 : 1;
    }
  }
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  const length = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const x = pa.prerelease[i];
    const y = pb.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const delta = Number(x) - Number(y);
      if (delta !== 0) return delta < 0 ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

// Release versions must move forward: reusing or downgrading a version would
// ship an older build under a channel that users already have.
export function assertVersionStrictlyGreater(target, current) {
  assertValidVersion(target);
  assertValidVersion(current);
  if (compareVersions(target, current) <= 0) {
    throw new Error(
      `Target version ${target} must be strictly greater than the current version ${current}: ` +
        'release versions must never repeat or move backwards',
    );
  }
  return true;
}

export function releaseTagFor(version) {
  assertValidVersion(version);
  return `v${version}`;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(['--dry-run', '--allow-dirty', '--skip-cargo-lock', '--help']);
const VALUE_FLAGS = new Set([
  '--phase',
  '--version',
  '--tag',
  '--ssh-host',
  '--remote-workdir',
  '--repo',
  '--staging-root',
  '--archive-roots',
  '--site-dir',
  '--deploy-script',
  '--site-base-url',
  '--site-probe-routes',
  '--cargo-xwin-command',
  '--remote-build-command',
  '--dist-json',
  '--result-json',
  '--max-fallback-entries',
]);

function tokenizeArgs(argv) {
  const parsed = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (BOOLEAN_FLAGS.has(arg)) {
      parsed[arg.slice(2)] = true;
      continue;
    }
    if (arg.startsWith('--')) {
      if (!VALUE_FLAGS.has(arg)) {
        throw new Error(`Unknown option: ${arg}\n\n${RELEASE_USAGE}`);
      }
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}\n\n${RELEASE_USAGE}`);
      }
      i += 1;
      parsed[arg.slice(2)] = value;
      continue;
    }
    positionals.push(arg);
  }
  if (positionals.length > 1) {
    throw new Error(`Unexpected extra arguments: ${positionals.slice(1).join(', ')}\n\n${RELEASE_USAGE}`);
  }
  return { flags: parsed, positionalPhase: positionals[0] };
}

function splitList(value, separator) {
  return value
    .split(separator)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function assertSafeSshHost(host) {
  if (typeof host !== 'string' || !/^[A-Za-z0-9._@-]+$/.test(host)) {
    throw new Error(`Invalid --ssh-host value: ${host}`);
  }
  return host;
}

function assertSafeRemoteWorkdir(workdir) {
  if (
    typeof workdir !== 'string'
    || workdir.length === 0
    || !/^[A-Za-z0-9._/@~-]+$/.test(workdir)
    || workdir.split('/').includes('..')
  ) {
    throw new Error(`Invalid --remote-workdir value: ${workdir}`);
  }
  return workdir;
}

function assertSafeReleaseTag(tag) {
  if (typeof tag !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(tag)) {
    throw new Error(`Invalid --tag value: ${tag}`);
  }
  return tag;
}

function assertSafeRepoSlug(repo) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid --repo value: ${repo}`);
  }
  return repo;
}

export function normalizeReleaseOptions(options = {}) {
  const phase = options.phase;
  if (!phase || !RELEASE_PHASES.includes(phase)) {
    throw new Error(`Missing or unknown phase: ${phase} (one of ${RELEASE_PHASES.join(', ')})`);
  }
  if (options.version) {
    assertValidVersion(options.version);
  } else if (PHASES_REQUIRING_VERSION.has(phase)) {
    throw new Error(`Phase ${phase} requires --version <x.y.z>`);
  }
  const version = options.version;
  const tag = options.tag ? assertSafeReleaseTag(options.tag) : (version ? releaseTagFor(version) : undefined);
  const sshHost = assertSafeSshHost(options.sshHost || DEFAULT_SSH_HOST);
  const remoteWorkdir = assertSafeRemoteWorkdir(options.remoteWorkdir || DEFAULT_REMOTE_WORKDIR);
  const repo = assertSafeRepoSlug(options.repo || DEFAULT_GITHUB_REPO);
  const siteDir = options.siteDir || DEFAULT_SITE_DIR;
  return {
    phase,
    version,
    tag,
    dryRun: Boolean(options.dryRun),
    allowDirty: Boolean(options.allowDirty),
    skipCargoLock: Boolean(options.skipCargoLock),
    sshHost,
    remoteWorkdir,
    distJson: options.distJson || DEFAULT_DIST_JSON,
    resultJson: options.resultJson || DEFAULT_RESULT_JSON,
    repo,
    stagingRoot: options.stagingRoot || DEFAULT_STAGING_ROOT,
    archiveRoots: options.archiveRoots
      ? splitList(options.archiveRoots, ',')
      : [...DEFAULT_ARCHIVE_ROOTS],
    siteDir,
    deployScript: options.deployScript || `${siteDir}/${DEFAULT_DEPLOY_SCRIPT}`.replaceAll('\\', '/'),
    siteBaseUrl: options.siteBaseUrl,
    siteProbeRoutes: options.siteProbeRoutes
      ? splitList(options.siteProbeRoutes, ';')
      : [...DEFAULT_SITE_PROBE_ROUTES],
    cargoXwinCommand: options.cargoXwinCommand || DEFAULT_CARGO_XWIN_COMMAND,
    remoteBuildCommand: options.remoteBuildCommand,
    maxFallbackEntries: options.maxFallbackEntries
      ? Number(options.maxFallbackEntries)
      : DEFAULT_MAX_FALLBACK_ENTRIES,
  };
}

export function parseReleaseArgs(argv) {
  const { flags, positionalPhase } = tokenizeArgs(argv);
  const camel = (key) => key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const options = { phase: flags.phase || positionalPhase };
  for (const [key, value] of Object.entries(flags)) {
    options[camel(key)] = value;
  }
  if (flags.help) {
    return { ...normalizeReleaseOptions({ phase: 'plan', version: '0.0.0' }), help: true };
  }
  return normalizeReleaseOptions(options);
}

// ---------------------------------------------------------------------------
// Execution plan
// ---------------------------------------------------------------------------

function step(id, title, kind, command, description, extra = {}) {
  return { id, title, kind, command: command ?? null, description, ...extra };
}

/**
 * Builds the auditable execution plan for a phase. Every side-effectful phase
 * renders its real commands here, which is exactly what --dry-run prints, so
 * an operator can review the whole release before anything runs.
 *
 * `ctx` carries run-time facts the plan can only know after earlier probes
 * (current version, baseline commit, overlay manifest, remote result list).
 */
export function buildExecutionPlan(phase, opts, ctx = {}) {
  const steps = [];
  switch (phase) {
    case 'plan': {
      steps.push(
        step('plan.branch', 'Assert the current branch is main', 'git', 'git rev-parse --abbrev-ref HEAD'),
        step('plan.tree', 'Assert the working tree is clean', 'git', 'git status --porcelain', opts.allowDirty ? '--allow-dirty set: dirty tree is reported but not fatal' : 'a dirty tree refuses the release unless --allow-dirty is passed'),
        step('plan.version', 'Assert the target version is strictly greater than the current one', 'local', null, ctx.currentVersion ? `current package.json version: ${ctx.currentVersion} -> target ${opts.version}` : `target ${opts.version}`),
        step('plan.tag', 'Assert the target tag does not exist on origin yet', 'git', `git ls-remote --tags origin refs/tags/${opts.tag}`, 'reusing a release tag is rejected'),
      );
      break;
    }
    case 'bump': {
      const lockMode = opts.skipCargoLock
        ? '--skip-cargo-lock'
        : `--remote-cargo-lock ${opts.sshHost} --remote-workdir ${opts.remoteWorkdir}`;
      steps.push(
        step('bump.version', 'Write the new version into all eight version files', 'node', `node scripts/set-build-version.mjs --version ${opts.version} ${lockMode}`),
        step('bump.verify', 'Verify every version file matches the target', 'node', `node scripts/verify-release-version-sync.mjs --version ${opts.version}`),
      );
      break;
    }
    case 'build-win': {
      steps.push(
        step('build.baseline', 'Read the baseline commit of the remote hot-cache checkout', 'ssh', `ssh "${opts.sshHost}" 'cat ${opts.remoteWorkdir}/${opts.distJson}'`),
        step('build.diff', 'Diff the local tree against the baseline commit', 'git', ctx.baselineCommit ? `git diff --name-status ${ctx.baselineCommit} HEAD` : 'git diff --name-status <baselineCommit> HEAD'),
        step('build.overlay', 'Build the incremental overlay manifest (deleted files included)', 'local', null, ctx.overlay ? `${ctx.overlay.files.length} changed file(s), ${ctx.overlay.deletions.length} deletion(s)` : 'changed + deleted files from the diff'),
        step('build.push', 'Stream the overlay tar to the remote checkout', 'ssh', buildOverlayPushCommand({ sshHost: opts.sshHost, remoteWorkdir: opts.remoteWorkdir })),
        step('build.verify-sha', 'Verify every pushed file digest on the remote side', 'ssh', `ssh "${opts.sshHost}" 'cd "${opts.remoteWorkdir}" && sha256sum -c "__overlay__/SHA256SUMS"'`, 'skipped when the overlay is empty'),
        step('build.apply-deletions', 'Apply the deletion manifest on the remote checkout', 'ssh', buildApplyDeletionsCommand({ sshHost: opts.sshHost, remoteWorkdir: opts.remoteWorkdir }), 'skipped when the diff has no deletions'),
        step('build.parallel', 'Run the 4-way parallel build (web-ui / web-ui-next / electron / cargo xwin)', 'ssh', opts.remoteBuildCommand || buildRemoteBuildCommand({ sshHost: opts.sshHost, remoteWorkdir: opts.remoteWorkdir, cargoXwinCommand: opts.cargoXwinCommand })),
        step('build.package', 'Package the Windows NSIS installer and portable EXE', 'ssh', buildElectronBuilderCommand({ sshHost: opts.sshHost, remoteWorkdir: opts.remoteWorkdir })),
        step('build.result', 'Pull result.json and verify artifact versions/digests', 'ssh', `ssh "${opts.sshHost}" 'cat "${opts.remoteWorkdir}/${opts.resultJson}"'`),
      );
      break;
    }
    case 'stage': {
      steps.push(
        step('stage.result', 'Read the remote artifact manifest', 'ssh', `ssh "${opts.sshHost}" 'cat "${opts.remoteWorkdir}/${opts.resultJson}"'`),
        step('stage.digests', 'Take sha256sum of every artifact on the remote side', 'ssh', ctx.artifactPaths ? buildRemoteSha256Command({ sshHost: opts.sshHost, paths: ctx.artifactPaths }) : 'ssh "host" \'sha256sum -- "<artifact>" ...\''),
        step('stage.download', 'Download setup EXE / portable EXE / win-unpacked.tar.gz', 'scp', ctx.artifactPaths ? `scp "${opts.sshHost}:${ctx.artifactPaths[0]}" "<staging tmp>/"` : 'scp "host:<artifact>" "<staging tmp>/"'),
        step('stage.verify', 'Verify downloaded digests against the remote list (both ends)', 'local', null, 'a single byte difference aborts staging'),
        step('stage.atomic', 'Atomically move artifacts into the staging root', 'fs', null, `${opts.stagingRoot} — atomic rename per file; a running Flint process is never killed`),
        step('stage.archive', 'Copy artifacts to the archive roots and write SHA256SUMS.txt', 'fs', null, opts.archiveRoots.join(', ')),
      );
      break;
    }
    case 'publish': {
      steps.push(
        step('publish.tag-check', 'Re-check the tag is unused on origin', 'git', `git ls-remote --tags origin refs/tags/${opts.tag}`),
        step('publish.view', 'Look for an existing release with this tag (idempotency)', 'gh', `gh release view ${opts.tag} --repo ${opts.repo}`),
        step('publish.create', 'Create the GitHub pre-release', 'gh', `gh release create ${opts.tag} --repo ${opts.repo} --target main --prerelease --title "Flint ${opts.version}" --generate-notes`, ctx.existingRelease ? 'existing release found: creation is skipped' : 'skipped automatically when the release already exists'),
        step('publish.upload', 'Upload Windows artifacts and SHA256SUMS.txt', 'gh', `gh release upload ${opts.tag} --repo ${opts.repo} --clobber <assets...>`),
      );
      break;
    }
    case 'macos': {
      steps.push(
        step('macos.workflow', 'Trigger the macOS release workflow (arch=both, upload to release)', 'gh', `gh workflow run ${DEFAULT_MACOS_WORKFLOW} --repo ${opts.repo} -f release_tag=${opts.tag} -f checkout_ref=main -f arch=both -f upload_to_release=true`),
      );
      break;
    }
    case 'site': {
      steps.push(
        step('site.read', 'Read public/_worker.js from the flint-site checkout', 'fs', null, opts.siteDir),
        step('site.inject', 'Inject the structured latest-release fallback entry', 'local', null, `tag ${opts.tag}, fallback list capped at ${opts.maxFallbackEntries} entries`),
        step('site.write', 'Write the updated _worker.js back', 'fs', null, 'structured JSON update between the flint-releases markers, never hand-spliced'),
        step('site.deploy', 'Run the site deploy script', 'powershell', `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${opts.deployScript}`),
        step('site.probe', 'Probe every public route after deploy', 'http', opts.siteBaseUrl ? `${opts.siteBaseUrl}${opts.siteProbeRoutes.join(' ')}` : '<site-base-url> / /api/releases / dl/latest/*', opts.siteBaseUrl ? null : 'pass --site-base-url to enable the probe'),
      );
      break;
    }
    case 'all': {
      for (const sub of RELEASE_PHASES.filter((p) => p !== 'all')) {
        steps.push(...buildExecutionPlan(sub, opts, ctx));
      }
      break;
    }
    default:
      throw new Error(`Unknown phase: ${phase}`);
  }
  return steps;
}

export function summarizePlan(steps, { dryRun = true } = {}) {
  const header = dryRun ? 'DRY-RUN execution plan (nothing will run):' : 'Execution plan:';
  const lines = [header];
  steps.forEach((current, index) => {
    lines.push(`  ${index + 1}. [${current.kind}] ${current.title}`);
    if (current.command) {
      lines.push(`       $ ${current.command}`);
    }
    if (current.description) {
      lines.push(`       # ${current.description}`);
    }
  });
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Overlay (incremental build push)
// ---------------------------------------------------------------------------

// dist/version.json written by the previous remote build records which commit
// the hot-cache checkout currently holds.
export function extractBaselineCommit(versionJsonText) {
  let parsed;
  try {
    parsed = JSON.parse(versionJsonText);
  } catch (error) {
    throw new Error(`dist/version.json is not valid JSON: ${error.message}`);
  }
  const keys = ['gitCommitFull', 'commitHash', 'commit', 'gitCommit'];
  for (const key of keys) {
    const value = parsed[key];
    if (typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value.trim())) {
      return value.trim();
    }
  }
  throw new Error(
    `dist/version.json has no usable commit hash (looked for ${keys.join(', ')}; found ${Object.keys(parsed).join(', ')})`,
  );
}

// `git diff --name-status <base> HEAD` lines: `M\tpath`, `A\tpath`, `D\tpath`,
// `T\tpath`, `R100\told\tnew`, `C100\tfrom\tto`. Rename detection is on by
// default in modern git, so renames must be understood, not crashed on.
export function parseNameStatusDiff(output) {
  const entries = [];
  const invalid = [];
  for (const rawLine of String(output).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = parts[0][0];
    if (parts.length >= 3 && (status === 'R' || status === 'C')) {
      entries.push({ status, file: parts[1], file2: parts[2] });
    } else if (parts.length === 2 && /^[AMDT]/.test(status)) {
      entries.push({ status, file: parts[1] });
    } else {
      invalid.push(line);
    }
  }
  return { entries, invalid };
}

function isUnsafeRepoPath(repoPath) {
  if (typeof repoPath !== 'string' || repoPath.length === 0) return true;
  if (repoPath.includes('\\')) return true;
  if (repoPath.startsWith('/')) return true;
  if (/^[A-Za-z]:/.test(repoPath)) return true;
  if (repoPath.endsWith('/')) return true;
  return repoPath.split('/').some((segment) => segment === '..' || segment.length === 0);
}

export function buildOverlayManifest(entries) {
  const files = new Set();
  const deletions = new Set();
  const warnings = [];
  for (const entry of entries) {
    // git may decorate the status letter with a score ("R100", "C90"): the
    // first character carries the meaning.
    const status = String(entry.status || '')[0];
    if (isUnsafeRepoPath(entry.file) || (entry.file2 && isUnsafeRepoPath(entry.file2))) {
      warnings.push(`skipped unsafe path: ${entry.file}${entry.file2 ? ` -> ${entry.file2}` : ''}`);
      continue;
    }
    if (status === 'A' || status === 'M' || status === 'T') {
      files.add(entry.file);
    } else if (status === 'D') {
      deletions.add(entry.file);
    } else if (status === 'R') {
      // A rename removes the old path and adds the new one; the overlay tar
      // carries the new content and the deletion manifest removes the old file.
      deletions.add(entry.file);
      files.add(entry.file2);
    } else if (status === 'C') {
      files.add(entry.file2);
    } else {
      warnings.push(`skipped unsupported diff status ${entry.status}: ${entry.file}`);
    }
  }
  for (const file of files) {
    if (deletions.has(file)) {
      // Content added again at a path that was also deleted: tar wins.
      deletions.delete(file);
    }
  }
  return {
    files: [...files].sort(),
    deletions: [...deletions].sort(),
    warnings,
  };
}

export function buildOverlayPushCommand({ sshHost, remoteWorkdir, listPath = '.flint-overlay-files.txt' }) {
  return `tar -czf - -T "${listPath}" | ssh "${sshHost}" 'mkdir -p "${remoteWorkdir}" && tar -xzf - -C "${remoteWorkdir}"'`;
}

export function buildApplyDeletionsCommand({ sshHost, remoteWorkdir }) {
  return `ssh "${sshHost}" 'cd "${remoteWorkdir}" && tr -d "\\r" < "__overlay__/deletions.txt" | xargs -r -d "\\n" rm -f --'`;
}

// ---------------------------------------------------------------------------
// Remote 4-way parallel build
// ---------------------------------------------------------------------------

/**
 * Composes the remote build script: four independent build pipelines run in
 * parallel inside the hot-cache checkout, then electron-builder packages the
 * Windows NSIS installer and portable EXE. Every pipeline logs to its own file
 * and one failing pipeline fails the whole command. The remote script contains
 * no single quotes so it can be wrapped in one for ssh.
 */
export function buildRemoteBuildCommand({ sshHost, remoteWorkdir, cargoXwinCommand = DEFAULT_CARGO_XWIN_COMMAND }) {
  const script = [
    `cd "${remoteWorkdir}" || exit 1`,
    `export RUSTUP_HOME=/var/lib/data/flint-builder/rustup CARGO_HOME=/var/lib/data/flint-builder/cargo`,
    `export PATH="$CARGO_HOME/bin:$PATH"`,
    `mkdir -p logs`,
    `( node scripts/build-web-parallel.mjs ) > logs/build-web-ui.log 2>&1 & p1=$!`,
    `( pnpm --dir src/web-ui-next run build ) > logs/build-web-ui-next.log 2>&1 & p2=$!`,
    `( pnpm --dir src/apps/electron run build ) > logs/build-electron.log 2>&1 & p3=$!`,
    `( ${cargoXwinCommand} ) > logs/build-cargo-xwin.log 2>&1 & p4=$!`,
    `rc=0; wait $p1 || rc=1; wait $p2 || rc=1; wait $p3 || rc=1; wait $p4 || rc=1`,
    `if [ "$rc" -ne 0 ]; then exit $rc; fi`,
    `( cd src/apps/electron && npx electron-builder --win nsis portable --x64 ) > logs/build-electron-builder.log 2>&1`,
  ].join('; ');
  return `ssh "${sshHost}" '${script}'`;
}

export function buildElectronBuilderCommand({ sshHost, remoteWorkdir }) {
  return `ssh "${sshHost}" 'cd "${remoteWorkdir}/src/apps/electron" && npx electron-builder --win nsis portable --x64'`;
}

export function buildRemoteSha256Command({ sshHost, paths }) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('buildRemoteSha256Command requires at least one artifact path');
  }
  const quoted = paths.map((p) => `"${assertSafeRemotePath(p)}"`).join(' ');
  return `ssh "${sshHost}" 'sha256sum -- ${quoted}'`;
}

function assertSafeRemotePath(repoPath) {
  if (typeof repoPath !== 'string' || repoPath.length === 0) {
    throw new Error(`Unsafe remote artifact path: ${repoPath}`);
  }
  if (/["'`$\n\r;|&<>\\]/.test(repoPath) || repoPath.includes('..')) {
    throw new Error(`Unsafe remote artifact path: ${repoPath}`);
  }
  return repoPath;
}

// ---------------------------------------------------------------------------
// Digest checklists
// ---------------------------------------------------------------------------

// POSIX `sha256sum -c` checklist format: "<hex digest>  <path>" (two spaces).
export function formatSha256Sums(entries) {
  return `${entries.map((entry) => `${entry.sha256.toLowerCase()}  ${entry.path}`).join('\n')}\n`;
}

export function parseSha256SumOutput(text) {
  const digests = new Map();
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Unrecognized sha256sum output line: ${line}`);
    }
    digests.set(match[2], match[1].toLowerCase());
  }
  return digests;
}

export function verifyArtifactDigests(expectedEntries, actualText) {
  const actual = parseSha256SumOutput(actualText);
  const mismatches = [];
  for (const entry of expectedEntries) {
    const found = actual.get(entry.path);
    if (!found) {
      mismatches.push({ path: entry.path, expected: entry.sha256.toLowerCase(), actual: null });
    } else if (found !== entry.sha256.toLowerCase()) {
      mismatches.push({ path: entry.path, expected: entry.sha256.toLowerCase(), actual: found });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

// ---------------------------------------------------------------------------
// Artifacts & staging
// ---------------------------------------------------------------------------

/**
 * Extracts the artifact list from the remote result.json. The manifest shape
 * evolved across lanes, so the tolerant reader accepts either an `artifacts`
 * array (of strings or objects) or named fields for the three Windows
 * deliverables, and records digests when the manifest carries them.
 */
export function extractStageArtifacts(resultJsonText) {
  let parsed;
  try {
    parsed = JSON.parse(resultJsonText);
  } catch (error) {
    throw new Error(`result.json is not valid JSON: ${error.message}`);
  }
  const artifacts = [];
  const pushArtifact = (value) => {
    if (!value) return;
    if (typeof value === 'string') {
      artifacts.push({ path: value, sha256: undefined });
    } else if (typeof value === 'object') {
      const artifactPath = value.path || value.file || value.name || value.remotePath;
      if (artifactPath) {
        artifacts.push({
          path: artifactPath,
          sha256: value.sha256 || value.sha256sum || value.digest || undefined,
        });
      }
    }
  };
  if (Array.isArray(parsed.artifacts)) {
    parsed.artifacts.forEach(pushArtifact);
  } else if (Array.isArray(parsed.files)) {
    parsed.files.forEach(pushArtifact);
  } else {
    for (const key of ['setupExe', 'portableExe', 'winUnpackedTar', 'setup', 'portable', 'winUnpackedTarGz']) {
      pushArtifact(parsed[key]);
    }
  }
  const usable = artifacts.filter((artifact) => !isUnsafeRepoPath(artifact.path) && !artifact.path.includes('..'));
  if (usable.length === 0) {
    throw new Error('result.json lists no downloadable artifacts (looked for artifacts/files arrays and setup/portable fields)');
  }
  return { version: parsed.version, commit: parsed.commit || parsed.commitHash || parsed.gitCommitFull, artifacts: usable };
}

export function atomicStagePlan(targetPath) {
  return {
    finalPath: targetPath,
    tmpPath: `${targetPath}.flint-stage-tmp`,
    description: 'write to the tmp path, then rename over the final path in the same directory (atomic per file); a running Flint process is never killed',
  };
}

// ---------------------------------------------------------------------------
// Publish (idempotent GitHub pre-release)
// ---------------------------------------------------------------------------

export function planPublishAssets({ tag, repo, existingRelease, assets }) {
  if (!tag) throw new Error('planPublishAssets requires a tag');
  if (!Array.isArray(assets) || assets.length === 0) {
    throw new Error('planPublishAssets requires at least one asset');
  }
  const create = !existingRelease;
  const commands = [];
  if (create) {
    commands.push(`gh release create ${tag} --repo ${repo} --target main --prerelease --title "Flint ${tag.replace(/^v/, '')}" --generate-notes`);
  }
  commands.push(`gh release upload ${tag} --repo ${repo} --clobber ${assets.join(' ')}`);
  return { create, upload: assets, commands };
}

// ---------------------------------------------------------------------------
// Site fallback entry (_worker.js)
// ---------------------------------------------------------------------------

// The worker keeps its fallback release list between two marker comments. The
// block content is pure JSON, so updates parse, merge and re-serialize instead
// of hand-splicing JavaScript text. A checkout without the markers gets a
// precise error describing the one-time setup, never a silent rewrite.
export const WORKER_RELEASES_BEGIN_MARKER = 'flint-releases:start';
export const WORKER_RELEASES_END_MARKER = 'flint-releases:end';

export function buildReleaseFallbackEntry({ tag, version, channel = 'stable', publishedAt, urls = {} }) {
  if (!tag || !tag.startsWith('v')) {
    throw new Error(`buildReleaseFallbackEntry requires a tag like v1.2.2, got: ${tag}`);
  }
  assertValidVersion(version);
  return {
    tag,
    version,
    channel,
    prerelease: isPrerelease(version),
    publishedAt: publishedAt || new Date().toISOString(),
    urls,
  };
}

function findWorkerBlock(source) {
  const beginIndex = source.indexOf(`// ${WORKER_RELEASES_BEGIN_MARKER}`);
  const endIndex = source.indexOf(`// ${WORKER_RELEASES_END_MARKER}`);
  if (beginIndex < 0 || endIndex < 0 || endIndex < beginIndex) {
    throw new Error(
      'public/_worker.js has no "// ' + WORKER_RELEASES_BEGIN_MARKER + '" / "// ' + WORKER_RELEASES_END_MARKER +
        '" block. Add the markers once around the fallback release list (pure JSON array between them), e.g.:\n' +
        `// ${WORKER_RELEASES_BEGIN_MARKER}\n[]\n// ${WORKER_RELEASES_END_MARKER}`,
    );
  }
  const beginContent = beginIndex + `// ${WORKER_RELEASES_BEGIN_MARKER}`.length;
  const body = source.slice(beginContent, endIndex).trim();
  let releases;
  try {
    const jsonBody = body.replace(/^export\s+default\s+/, '').replace(/;$/, '').trim();
    releases = JSON.parse(jsonBody || '[]');
  } catch (error) {
    throw new Error(`The _worker.js releases block is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(releases)) {
    throw new Error('The _worker.js releases block must contain a JSON array');
  }
  return { beginIndex, endIndex, releases };
}

export function extractWorkerReleases(source) {
  return findWorkerBlock(source).releases;
}

export function injectWorkerFallbackEntry(source, entry, { maxEntries = DEFAULT_MAX_FALLBACK_ENTRIES } = {}) {
  const block = findWorkerBlock(source);
  const previous = block.releases.filter((item) => item.tag !== entry.tag);
  const replacedPrevious = previous.length !== block.releases.length;
  const releases = [entry, ...previous].slice(0, maxEntries);
  const beginMarker = `// ${WORKER_RELEASES_BEGIN_MARKER}`;
  const endMarker = `// ${WORKER_RELEASES_END_MARKER}`;
  const updated = `${source.slice(0, block.beginIndex)}${beginMarker}\n${JSON.stringify(releases, null, 2)}\n${endMarker}${source.slice(block.endIndex + endMarker.length)}`;
  return { source: updated, releases, replacedPrevious };
}

export function renderWorkerReleasesBlock(releases) {
  return `// ${WORKER_RELEASES_BEGIN_MARKER}\n${JSON.stringify(releases, null, 2)}\n// ${WORKER_RELEASES_END_MARKER}`;
}

// ---------------------------------------------------------------------------
// Site HTTP probe
// ---------------------------------------------------------------------------

export function siteProbePlan(baseUrl, routes) {
  if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
    throw new Error(`siteProbePlan requires an absolute http(s) base URL, got: ${baseUrl}`);
  }
  return routes.map((route) => ({ url: `${baseUrl.replace(/\/$/, '')}/${route.replace(/^\//, '')}`, method: 'GET' }));
}

export async function verifySiteRoutes(fetchImpl, baseUrl, routes, { timeoutMs = 30_000 } = {}) {
  const plan = siteProbePlan(baseUrl, routes);
  const results = [];
  for (const probe of plan) {
    const response = await fetchImpl(probe.url, {
      method: probe.method,
      signal: AbortSignal.timeout(timeoutMs),
    });
    results.push({ url: probe.url, status: response.status, ok: response.status >= 200 && response.status < 300 });
  }
  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) {
    throw new Error(
      `Site probe failed for ${failed.length}/${results.length} route(s): ` +
        failed.map((result) => `${result.url} -> ${result.status}`).join(', '),
    );
  }
  return results;
}
