'use strict';

const { execFileSync, spawn } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path').posix;

/**
 * Commands that stay with WSL's own Node.js, because they write into this Linux home: the skill and agent setup for
 * the agents that run inside WSL.
 */
const LINUX_COMMANDS = new Set(['skill', 'setup']);

/** Names of the variables a handed-off command still reads on Windows. */
const SHARED_VARIABLES = /^(?:SLIPWING|AGENT_DESKTOP|AGENT_BROWSER)_/;

/** Whether this is Linux inside WSL, where `slipwing` reaches the Windows install through the Windows PATH. */
function inWsl({ env = process.env, platform = process.platform, release = osRelease } = {}) {
  if (platform !== 'linux') return false;
  return Boolean(env.WSL_DISTRO_NAME) || /microsoft/i.test(release());
}

function osRelease() {
  try {
    return readFileSync('/proc/sys/kernel/osrelease', 'utf8');
  } catch {
    return '';
  }
}

/** Whether this command goes to the Windows Slipwing: every command run inside WSL except the ones that set up WSL. */
function handsOff(args, options) {
  return inWsl(options) && !LINUX_COMMANDS.has(args[0]);
}

/** The Windows Node.js on WSL's PATH, which WSL appends from Windows by default. */
function windowsNode({ env = process.env, exists = existsSync } = {}) {
  for (const dir of (env.PATH ?? '').split(':')) {
    if (dir.startsWith('/mnt/') && exists(join(dir, 'node.exe'))) return join(dir, 'node.exe');
  }
  return undefined;
}

function windowsPath(path) {
  return execFileSync('wslpath', ['-w', path], { encoding: 'utf8' }).trim();
}

/** The arguments with each existing absolute Linux path, alone or after `--name=`, given as its Windows path. */
function translateArgs(args, { toWindows = windowsPath, exists = existsSync } = {}) {
  const one = value => value.length > 1 && value.startsWith('/') && exists(value) ? toWindows(value) : value;
  return args.map(arg => {
    const option = /^(--[a-z][a-z-]*=)(\/.*)$/.exec(arg);
    return option ? option[1] + one(option[2]) : one(arg);
  });
}

/** `WSLENV` extended with the Slipwing and agent variables set here, so the Windows process sees them too. */
function sharedEnv(env = process.env) {
  const listed = (env.WSLENV ?? '').split(':').filter(Boolean);
  const names = new Set(listed.map(entry => entry.split('/')[0]));
  const added = Object.keys(env).filter(name => SHARED_VARIABLES.test(name) && !names.has(name));
  return { ...env, WSLENV: [...listed, ...added].join(':') };
}

/**
 * Runs the command with the Windows Node.js, which owns the desktop, the user's Chrome and Slipwing's saved state,
 * and returns its exit code. Standard input and output pass straight through, so `slipwing mcp` works from WSL too.
 */
function handOff(script, args) {
  const node = windowsNode();
  if (!node) {
    throw new Error('Slipwing runs on the Windows side, and no Windows node.exe is on the WSL PATH. ' +
      'Install Node.js 22 or later on Windows, or turn on appendWindowsPath in /etc/wsl.conf.');
  }
  const child = spawn(node, [windowsPath(script), ...translateArgs(args)], { stdio: 'inherit', env: sharedEnv() });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

module.exports = { handOff, handsOff, inWsl, sharedEnv, translateArgs, windowsNode };
