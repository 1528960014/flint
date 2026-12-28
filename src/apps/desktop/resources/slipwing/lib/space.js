'use strict';

const { spawn, execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { invoke } = require('./script-call');

const SESSION = 'space';

/** The agent's own browser profile. Sign-ins made in it stay there between runs. */
function spaceDir() {
  // Beside the state root, never inside it: the CLI must be the one to create that private folder.
  return (process.env.AGENT_DESKTOP_HOME ?? join(homedir(), '.agent-desktop')) + '-space';
}

/** The installed Chrome is kept up to date; prefer it for a profile that holds sign-ins. */
function installedChrome(env = process.env) {
  if (env.AGENT_DESKTOP_SPACE_CHROME) return env.AGENT_DESKTOP_SPACE_CHROME;
  return [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
    .filter(Boolean)
    .map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    .find(path => existsSync(path));
}

function spaceFlags(chrome = installedChrome()) {
  return ['--session', SESSION, '--profile', spaceDir(), ...(chrome ? ['--executable-path', chrome] : [])];
}

/**
 * Opens the sign-in page in the installed Chrome as a plain browser: no CDP and no automation flags, so a
 * security challenge treats it as a real browser. The profile is the one page commands use with --space, so a
 * sign-in made here is kept there. On Windows a child that is not detached is killed when this command exits,
 * so the window would close before the user could sign in.
 */
function extraLaunchArgs(env = process.env) {
  const raw = env.AGENT_BROWSER_ARGS;
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

function openSignIn(chrome, url, profile, start = spawn) {
  const child = start(
    chrome,
    [...extraLaunchArgs(), '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', url],
    { stdio: 'ignore', detached: true, windowsHide: true },
  );
  child.on('error', () => {});
  child.unref();
}

/**
 * The sign-in window is plain Chrome, so the browser tool cannot close it. The Chrome that owns the profile is
 * found by its --user-data-dir argument and asked to close its window, which lets Chrome flush the sign-in to
 * disk before it exits. Waiting for it to exit keeps the next run --space from finding the profile still in use.
 * The profile is the agent's own, so the user's Chrome is never touched.
 */
function closeSignIn(profile) {
  const command = [
    String.raw`$profile = '(?:^|\s)(?:"--user-data-dir=' + [regex]::Escape($env:SLIPWING_SPACE_PROFILE) + '"|--user-data-dir="?' + [regex]::Escape($env:SLIPWING_SPACE_PROFILE) + '"?)(?:\s|$)'`,
    `$ids = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -match $profile -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId })`,
    'foreach ($id in $ids) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() } }',
    'if ($ids.Count) { Wait-Process -Id $ids -Timeout 10 -ErrorAction SilentlyContinue }',
  ].join('; ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, SLIPWING_SPACE_PROFILE: profile } });
  } catch { /* No plain Chrome held the profile, or it could not be closed. */ }
}

/**
 * `login` shows the agent's own browser window so the user can sign in to a site once. The window is the
 * installed Chrome opened directly, so a security challenge runs as it does for a person; after `close` the
 * same profile runs in the background with the sign-in kept.
 */
async function space(binary, { login, close }, call = invoke, plain = { open: openSignIn, close: closeSignIn }) {
  const flags = spaceFlags();
  const ab = (args, timeout) => call(binary, [...flags, '--json', ...args], { timeout, browser: true });
  const closeBackground = async () => {
    try { await ab(['close'], 20000); } catch (error) {
      // Managed close is idempotent for a missing session. A refusal must
      // never become a successful close or a second launch on that profile.
      if (process.env.SLIPWING_GUARD || error.code === 'BROWSER_BUSY') throw error;
    }
  };
  if (login && close) throw new Error('Choose either --login URL or --close.');
  if (close) {
    await closeBackground();
    plain.close(spaceDir());
    return { window: 'closed', profile: spaceDir() };
  }
  if (login) {
    let url;
    try { url = new URL(login); } catch { /* reported below */ }
    if (!url || !['http:', 'https:'].includes(url.protocol)) throw new Error('--login takes the http or https address of the sign-in page.');
    const chrome = installedChrome();
    if (!chrome) throw new Error('No installed Chrome was found for the sign-in window.');
    await closeBackground();
    plain.open(chrome, url.href, spaceDir());
    return { window: 'visible', url: url.href, profile: spaceDir(),
      next: 'The user signs in in that window. Run space --close when the user is done; later runs with --space keep the sign-in.' };
  }
  if (process.env.SLIPWING_GUARD) {
    const { running } = await call(binary, ['--session', SESSION, '--flint-status'], { timeout: 5000, browser: true });
    const profile = spaceDir();
    return { running, profile, profile_exists: existsSync(profile) };
  }
  const { sessions = [] } = await call(binary, ['--json', 'session', 'list'], { timeout: 20000, browser: true });
  const running = sessions.some(entry => (entry.name ?? entry.session ?? entry) === SESSION);
  const profile = spaceDir();
  return { running, profile, profile_exists: existsSync(profile) };
}

module.exports = { space, spaceFlags, spaceDir, installedChrome, openSignIn, closeSignIn };
