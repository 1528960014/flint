#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every file that must carry the release version. The three Cargo manifests are
// also shipped to the remote builder by --remote-cargo-lock so the workspace
// resolves with the new versions before the lockfile is refreshed there.
export const VERSIONED_JSON_FILES = [
  'package.json',
  'OpenBitFun-Installer/package.json',
  'src/web-ui/package.json',
  'src/apps/electron/package.json',
];

export const CARGO_MANIFESTS = [
  'Cargo.toml',
  'OpenBitFun-Installer/src-tauri/Cargo.toml',
  'src/crates/services/page-function-runtime/Cargo.toml',
];

export const RELEASE_PLEASE_MANIFEST = '.release-please-manifest.json';

export const DEFAULT_REMOTE_WORKDIR = '/dev/shm/flint-wave5-work';
export const REMOTE_RUSTUP_HOME = '/var/lib/data/flint-builder/rustup';
export const REMOTE_CARGO_HOME = '/var/lib/data/flint-builder/cargo';

const USAGE = `Usage: node scripts/set-build-version.mjs --version <x.y.z> [options]

Options:
  --version <x.y.z>            Release version to write into all version files.
  --skip-cargo-lock            Update the version files but never invoke cargo
                               locally and leave Cargo.lock untouched.
  --remote-cargo-lock <host>   Refresh Cargo.lock on a remote build host (tar +
                               ssh) so no cargo binary is needed locally.
  --remote-workdir <dir>       Remote checkout used with --remote-cargo-lock
                               (default: ${DEFAULT_REMOTE_WORKDIR}).
  --help                       Show this help.`;

export function validateVersion(version) {
  if (typeof version !== 'string' || !/^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid build version: ${version}`);
  }
}

/**
 * Parses the CLI arguments. Exported so the release CLI and tests share one
 * strict parser: unknown flags and conflicting lock modes are rejected instead
 * of silently ignored.
 */
export function parseBuildVersionArgs(argv) {
  const parsed = {
    version: undefined,
    skipCargoLock: false,
    remoteCargoLock: undefined,
    remoteWorkdir: undefined,
    help: false,
  };
  const known = new Set([
    '--version',
    '--skip-cargo-lock',
    '--remote-cargo-lock',
    '--remote-workdir',
    '--help',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-cargo-lock') {
      parsed.skipCargoLock = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}\n${USAGE}`);
    }
    if (!known.has(arg)) {
      throw new Error(`Unknown option: ${arg}\n${USAGE}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${arg}\n${USAGE}`);
    }
    i += 1;
    if (arg === '--version') parsed.version = value;
    else if (arg === '--remote-cargo-lock') parsed.remoteCargoLock = value;
    else if (arg === '--remote-workdir') parsed.remoteWorkdir = value;
  }
  if (parsed.skipCargoLock && parsed.remoteCargoLock) {
    throw new Error('--skip-cargo-lock and --remote-cargo-lock are mutually exclusive\n' + USAGE);
  }
  if (parsed.remoteWorkdir && !parsed.remoteCargoLock) {
    throw new Error('--remote-workdir requires --remote-cargo-lock\n' + USAGE);
  }
  return parsed;
}

export function setBuildVersion(root, version, options = {}) {
  validateVersion(version);

  for (const relative of VERSIONED_JSON_FILES) {
    const file = path.join(root, relative);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.version = version;
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  }

  if (!version.includes('-')) {
    const manifestPath = path.join(root, RELEASE_PLEASE_MANIFEST);
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest['.'] = version;
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }
  }

  replaceVersion(
    path.join(root, 'Cargo.toml'),
    /^version = "[^"]+" # x-release-please-version$/m,
    `version = "${version}" # x-release-please-version`,
  );
  replaceVersion(
    path.join(root, 'OpenBitFun-Installer/src-tauri/Cargo.toml'),
    /^version = "[^"]+"$/m,
    `version = "${version}"`,
  );
  replaceVersion(
    path.join(root, 'src/crates/services/page-function-runtime/Cargo.toml'),
    /^version = "[^"]+"$/m,
    `version = "${version}"`,
  );

  if (options.skipCargoLock) {
    return { cargoLock: 'skipped' };
  }
  if (options.remoteCargoLock) {
    syncCargoLockRemote(root, {
      host: options.remoteCargoLock,
      remoteWorkdir: options.remoteWorkdir,
    });
    return { cargoLock: 'remote', host: options.remoteCargoLock };
  }
  syncCargoLock(root);
  return { cargoLock: 'local' };
}

// Workspace members inherit the root version, so the lockfile carries a copy of
// it for every member. Leaving those stale breaks any later `cargo --locked`
// invocation. Cargo has to do the rewrite: a text substitution would also catch
// third-party crates that happen to publish the same version string, and would
// miss members that pin a version of their own.
//
// This cannot run with --offline: resolving the workspace walks every source,
// and the git dependencies (tauri) are not in a cold CI cargo home yet.
function syncCargoLock(root) {
  if (!existsSync(path.join(root, 'Cargo.lock'))) {
    return;
  }

  const result = spawnSync('cargo', ['update', '--workspace'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`Failed to run cargo update: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `cargo update --workspace failed with exit code ${result.status}\n${result.stderr || ''}`,
    );
  }
}

function assertSafeSshHost(host) {
  if (typeof host !== 'string' || !/^[A-Za-z0-9._-]+$/.test(host)) {
    throw new Error(`Unsafe ssh host: ${host}`);
  }
}

// The remote command line is handed to ssh as ONE double-quoted argument, so
// these characters would still be expanded locally (or terminate that
// wrapper) before the command ever reaches the remote side.
function assertSafeRemoteWorkdir(remoteWorkdir) {
  if (typeof remoteWorkdir !== 'string' || remoteWorkdir.length === 0 || /["`$\\\r\n]/.test(remoteWorkdir)) {
    throw new Error(`Unsafe remote workdir: ${remoteWorkdir}`);
  }
  return remoteWorkdir;
}

function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/**
 * Builds the three shell commands used by the remote lock sync. Exported for
 * tests and the release CLI dry-run: the strings are the auditable contract,
 * not an implementation detail.
 *
 * The remote workdir must be a full checkout of this repository (for example
 * the /dev/shm hot-cache build tree on the build host): cargo has to resolve
 * every workspace member, so the manifests are extracted on top of it.
 *
 * Quoting contract: the remote command sits inside ONE double-quoted ssh
 * argument, and every path inside it keeps its own single quotes. Wrapping
 * the remote command in single quotes instead would nest the path quotes and
 * truncate the command at the first one
 * (ssh "host" 'cat '/dev/shm/x'/Cargo.lock''), and a workdir containing a
 * space would make the local shell split words and run `&&` locally.
 */
export function buildRemoteLockSyncCommands({ host, remoteWorkdir = DEFAULT_REMOTE_WORKDIR }) {
  assertSafeSshHost(host);
  assertSafeRemoteWorkdir(remoteWorkdir);
  const dir = shellSingleQuote(remoteWorkdir);
  const lock = shellSingleQuote(`${remoteWorkdir}/Cargo.lock`);
  const manifests = CARGO_MANIFESTS.join(' ');
  const cargoBin = `${REMOTE_CARGO_HOME}/bin/cargo`;
  return {
    push: `tar -czf - ${manifests} Cargo.lock | ssh "${host}" "mkdir -p ${dir} && tar -xzf - -C ${dir}"`,
    update: `ssh "${host}" "cd ${dir} && export RUSTUP_HOME=${REMOTE_RUSTUP_HOME} CARGO_HOME=${REMOTE_CARGO_HOME} && ${cargoBin} update --workspace --offline"`,
    pull: `ssh "${host}" "cat ${lock}"`,
  };
}

function defaultShellRun(command) {
  return spawnSync(command, {
    shell: true,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
}

/**
 * Refreshes Cargo.lock without any local cargo binary: push the bumped
 * manifests plus the current lock to the remote build host, run
 * `cargo update --workspace --offline` there with the pre-provisioned
 * RUSTUP_HOME/CARGO_HOME, and pull the rewritten lock back over the local one.
 *
 * `deps.run` is injectable so tests (and --dry-run in the release CLI) can
 * audit the commands without an ssh connection.
 */
export function syncCargoLockRemote(root, { host, remoteWorkdir = DEFAULT_REMOTE_WORKDIR } = {}, deps = {}) {
  if (!host) {
    throw new Error('--remote-cargo-lock requires an ssh host');
  }
  if (!existsSync(path.join(root, 'Cargo.lock'))) {
    throw new Error(`Cargo.lock was not found in ${root}`);
  }
  const run = deps.run || defaultShellRun;
  const commands = buildRemoteLockSyncCommands({ host, remoteWorkdir });

  const push = run(commands.push);
  if (push.error) {
    throw new Error(`Failed to push manifests to ${host}: ${push.error.message}`);
  }
  if (push.status !== 0) {
    throw new Error(`Pushing manifests to ${host} failed with exit code ${push.status}\n${push.stderr || ''}`);
  }

  const update = run(commands.update);
  if (update.error) {
    throw new Error(`Failed to run remote cargo update on ${host}: ${update.error.message}`);
  }
  if (update.status !== 0) {
    throw new Error(
      `Remote cargo update --workspace --offline failed on ${host} with exit code ${update.status}\n${update.stderr || ''}`,
    );
  }

  const pull = run(commands.pull);
  if (pull.error) {
    throw new Error(`Failed to pull Cargo.lock from ${host}: ${pull.error.message}`);
  }
  if (pull.status !== 0) {
    throw new Error(`Pulling Cargo.lock from ${host} failed with exit code ${pull.status}\n${pull.stderr || ''}`);
  }
  const lock = pull.stdout;
  if (!lock || !lock.trim()) {
    throw new Error(`Remote ${host} returned an empty Cargo.lock`);
  }
  writeFileSync(path.join(root, 'Cargo.lock'), lock, 'utf8');
  return { commands, lockBytes: Buffer.byteLength(lock, 'utf8') };
}

function replaceVersion(file, pattern, replacement) {
  const source = readFileSync(file, 'utf8');
  if (!pattern.test(source)) {
    throw new Error(`Version marker was not found in ${file}`);
  }
  writeFileSync(file, source.replace(pattern, replacement), 'utf8');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const parsed = parseBuildVersionArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(USAGE);
    } else {
      if (!parsed.version) {
        throw new Error('Missing required --version argument');
      }
      const result = setBuildVersion(ROOT, parsed.version, parsed);
      console.log(`[build-version] Updated release metadata to ${parsed.version}`);
      if (result.cargoLock === 'skipped') {
        console.log('[build-version] Cargo.lock left untouched (--skip-cargo-lock)');
      } else if (result.cargoLock === 'remote') {
        console.log(
          `[build-version] Cargo.lock refreshed on ${result.host} via cargo update --workspace --offline`,
        );
      }
    }
  } catch (error) {
    console.error(`[build-version] ${error.message || error}`);
    process.exit(1);
  }
}
