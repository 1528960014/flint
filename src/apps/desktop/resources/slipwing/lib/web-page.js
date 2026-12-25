'use strict';

const { execFileSync } = require('node:child_process');
const { mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const SESSION = 'agent-desktop-web';
const ROUTED = new Set(['click', 'type', 'edit', 'follow']);
const DESKTOP_ONLY = ['human', 'seed', 'visible', 'interval-ms', 'multiline', 'at', 'after', 'nth', 'stdin'];
const { parseWispUrl, resolveWispUrl, forUrl: wispForUrl, idleTimeoutMs } = require('./wisp-bidi');
const CONNECT_WAIT_MS = 120000;
const COMMAND_WAIT_MS = 20000;
const ROUTE_PROBE_MS = 4000;
const NO_ANSWER = 'The browser connection did not answer.';
const NAVIGATION_WAIT_MS = 7000;
const EXPECT_WAIT_MS = '3500';
const MISS = /not found|no element|no match|did not match|could not find|unable to find|found 0/i;
const EDGE_DEBUG_GUIDE = 'Open edge://inspect/#remote-debugging in Microsoft Edge and enable remote debugging first. 请在 Edge 地址栏打开 edge://inspect/#remote-debugging 并开启远程调试后再连接。';

function invalid(message) {
  return Object.assign(new Error(message), { code: 'INVALID_ARGS' });
}

function routeFile() {
  // Beside the state root, never inside it: the CLI must be the one to create that private folder.
  return (process.env.AGENT_DESKTOP_HOME ?? join(homedir(), '.agent-desktop')) + '-web-route.json';
}

function savedRoute() {
  try { return JSON.parse(readFileSync(routeFile(), 'utf8')); } catch { return undefined; }
}

/**
 * Returns the child environment for an `agent-browser` call.
 *
 * Chrome/Edge takeover sessions (`agent-desktop-web`, `--auto-connect`, `--cdp`)
 * MUST disable the daemon idle shutdown timer (`AGENT_BROWSER_IDLE_TIMEOUT_MS=0`);
 * otherwise the daemon exits after 3 minutes of quiet time (Wisp's default) and
 * Chrome 136+ re-prompts the user for remote-debugging approval on the next turn.
 */
function isPersistentBrowserCall(args) {
  if (!Array.isArray(args)) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--auto-connect' || arg === '--cdp') return true;
    if (arg === '--session' && args[i + 1] === SESSION) return true;
  }
  return false;
}

function browserCallEnv(args, baseEnv = process.env) {
  const idle = isPersistentBrowserCall(args) ? '0' : String(idleTimeoutMs(baseEnv));
  return { ...baseEnv, AGENT_BROWSER_IDLE_TIMEOUT_MS: idle };
}

function call(binary, args, timeout) {
  let out;
  try {
    const env = browserCallEnv(args, process.env);
    out = execFileSync(binary, args, { encoding: 'utf8', windowsHide: true, timeout, env, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    if (!err.stdout) throw new Error(NO_ANSWER);
    out = err.stdout;
  }
  const reply = JSON.parse(out);
  if (!(reply.success ?? reply.ok)) throw new Error(String(reply.error?.message ?? reply.error ?? 'The browser refused the command.'));
  return reply.data;
}

/**
 * Side-effect-free inspection of a named `agent-browser` daemon session via `session info`.
 * Never spawns a daemon, never launches a local headless Chrome, and never triggers `--auto-connect`.
 */
function inspectSession(binary, session, run = call) {
  try {
    const data = run(binary, ['--session', session, '--json', 'session', 'info'], ROUTE_PROBE_MS);
    if (!data || typeof data !== 'object') return { active: false };
    const runtime = data.runtime && typeof data.runtime === 'object' ? data.runtime : null;
    return {
      active: data.active === true,
      browserLaunched: runtime?.browserLaunched === true,
      browserConnected: runtime?.browserConnected === true,
      connectionKind: typeof runtime?.connectionKind === 'string' ? runtime.connectionKind : null,
      externalConnection: runtime?.externalConnection === true,
      pageCount: Number.isInteger(runtime?.pageCount) ? runtime.pageCount : 0,
      runtimeError: data.runtimeError ?? null,
    };
  } catch {
    return { active: false };
  }
}

/** True only when the daemon holds a verified live external CDP connection (never an empty shell or local headless Chrome). */
function isExternalBrowserConnected(info) {
  return Boolean(
    info
    && info.active === true
    && info.browserConnected === true
    && (info.connectionKind === 'external-cdp' || info.externalConnection === true),
  );
}

/** Checks whether a named agent-browser daemon session is currently alive without triggering Chrome auto-connect. */
function isSessionLive(binary, session, run = call) {
  return inspectSession(binary, session, run).active;
}

function sameRoute(left, right) {
  if (!left || !right) return false;
  if (left.session !== right.session) return false;
  if ((left.browser ?? null) !== (right.browser ?? null)) return false;
  if ((left.engine ?? null) !== (right.engine ?? null)) return false;
  const lf = Array.isArray(left.flags) ? left.flags : [];
  const rf = Array.isArray(right.flags) ? right.flags : [];
  return lf.length === rf.length && lf.every((flag, index) => flag === rf[index]);
}

function browser(binary, route, wait = COMMAND_WAIT_MS, run = call) {
  return (...command) => run(binary, ['--session', route.session, ...route.flags, '--json', ...command], wait);
}

/** The Wisp BiDi address a connect call asks for: `bidi`, a ws:// loopback address, or undefined for the Chrome channel. */
function bidiTarget(cdp) {
  const raw = String(cdp ?? '').trim();
  if (!raw) return undefined;
  if (/^wss?:\/\/[^/]+\/devtools\//i.test(raw)) return undefined;
  if (/^wss?:\/\//i.test(raw) || /^(bidi|wisp|camoufox)$/i.test(raw)) return parseWispUrl(raw);
  return undefined;
}

/** Connects to the Wisp engine, saves its route and answers the same receipt a Chrome connect does. */
async function wispConnect(bidi) {
  const wisp = wispForUrl(bidi, { idleTimeoutMs: idleTimeoutMs() });
  try {
    const info = await wisp.ensure();
    const route = { session: SESSION, engine: 'wisp', bidi };
    mkdirSync(dirname(routeFile()), { recursive: true });
    writeFileSync(routeFile(), JSON.stringify(route));
    return { connected: true, session: route.session, tabs: info.tabs ?? 0, engine: 'wisp' };
  } finally {
    // 探测并持久化路由后立即释放 BiDi 会话，避免短命 CLI 子进程挂起或占死单一 active session 槽位
    await wisp.close().catch(() => {});
  }
}

/** Reads the browser WebSocket endpoint Edge recorded while remote debugging was on. */
function edgeCdpUrl(localAppData = process.env.LOCALAPPDATA) {
  if (!localAppData) throw new Error('Microsoft Edge remote debugging is unavailable on this platform. ' + EDGE_DEBUG_GUIDE);
  const file = join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort');
  let content;
  try { content = readFileSync(file, 'utf8'); } catch (err) {
    throw new Error(`Microsoft Edge is not running with remote debugging (${err.code ?? err.message}). ` + EDGE_DEBUG_GUIDE);
  }
  const [portLine = '', pathLine = ''] = content.split(/\r?\n/);
  const portText = portLine.trim();
  const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
  const path = pathLine.trim();
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !path.startsWith('/') || /[\s\u0000-\u001f\u007f]/.test(path)) {
    throw new Error('The Edge DevToolsActivePort file is malformed. ' + EDGE_DEBUG_GUIDE);
  }
  return `ws://127.0.0.1:${port}${path}`;
}

/** The browser a connect call may target: the user's own Chrome, or their Edge over CDP. */
function connectTarget(browser) {
  if (browser === undefined || browser === null || String(browser).trim() === '') return undefined;
  const kind = String(browser).trim().toLowerCase();
  if (kind === 'chrome' || kind === 'edge') return kind;
  throw invalid(`connect --browser takes chrome or edge, not '${browser}'.`);
}

/** The route a connect call persists. A Chrome connect keeps the legacy shape (no browser field). */
function routeFor({ cdp, browser } = {}) {
  const kind = connectTarget(browser);
  return {
    session: SESSION,
    ...(kind === 'edge' ? { browser: 'edge' } : {}),
    flags: cdp ? ['--cdp', cdp, '--pin-tab'] : ['--auto-connect'],
  };
}

/** Opens the one connection later commands reuse: the Wisp engine, the user's Chrome, or their Edge (which may ask to allow it). */
async function connect(binary, { cdp, browser } = {}, run = call) {
  const kind = connectTarget(browser);
  if (kind === 'edge' && !cdp) cdp = edgeCdpUrl();
  // 显式指定 chrome 时禁止回落到遗留 Wisp BiDi 路由或环境变量，避免误连已退出的 Camoufox 端口
  const bidi = bidiTarget(cdp) ?? (cdp || kind === 'chrome' ? undefined : resolveWispUrl());
  if (bidi && (kind === 'edge' || kind === 'chrome')) {
    throw invalid(`connect --browser ${kind} takes a DevTools address, not a Wisp BiDi engine address.`);
  }
  if (bidi) return wispConnect(bidi);
  if (!binary) throw new Error('Set AGENT_BROWSER_BIN to the installed agent-browser executable.');
  const route = routeFor({ cdp, browser: kind });
  const existing = savedRoute();
  const info = inspectSession(binary, route.session, run);
  // Reuse ONLY an already-live daemon with a verified external CDP connection for the exact
  // same route. Never call bare `tab list` on an empty daemon (that auto-launches headless Chrome).
  if (sameRoute(existing, route) && isExternalBrowserConnected(info)) {
    try {
      const { tabs } = run(binary, ['--session', route.session, '--json', 'tab', 'list'], COMMAND_WAIT_MS);
      if (Array.isArray(tabs)) {
        return { connected: true, session: route.session, tabs: tabs.length, reused: true, ...(kind === 'edge' ? { browser: 'edge' } : {}) };
      }
    } catch {
      // Live external session dropped mid-flight; fall through to a fresh connect below.
    }
  }
  // If an accidental local headless browser was launched in the takeover session, close it
  // cleanly before attaching to the user's real Chrome/Edge.
  if (info.active && info.browserLaunched && info.connectionKind === 'local') {
    try {
      run(binary, ['--session', route.session, '--json', 'close'], ROUTE_PROBE_MS);
    } catch {
      // Best-effort cleanup before fresh attach.
    }
  }
  const { tabs } = run(binary, ['--session', route.session, ...route.flags, '--json', 'tab', 'list'], CONNECT_WAIT_MS);
  mkdirSync(dirname(routeFile()), { recursive: true });
  writeFileSync(routeFile(), JSON.stringify(route));
  return { connected: true, session: route.session, tabs: tabs.length, ...(kind === 'edge' ? { browser: 'edge' } : {}) };
}

function disconnect() {
  rmSync(routeFile(), { force: true });
  return { connected: false };
}

function decoded(page) {
  try { return JSON.parse(Buffer.from(page, 'base64url').toString()); } catch { return undefined; }
}

function encoded(saved) {
  return Buffer.from(JSON.stringify(saved)).toString('base64url');
}

function claim(ab, { url, title }) {
  if (title) {
    try { return ab('tab', 'claim', '--url', url, '--title', title); } catch (err) {
      if (err.message === NO_ANSWER) throw err;
    }
  }
  return ab('tab', 'claim', '--url', url);
}

/**
 * Marks a page handle as reachable over the connection when its tab can be bound. Reading a page
 * must not hang on a browser that is closed or is waiting for its user to allow the connection, so
 * the connection gets a few seconds to answer and is asked once. `connect` is the command that waits.
 */
function withRoute(binary, data, run = call) {
  const route = savedRoute();
  if (!route || !binary) return { ...data, route: 'desktop' };
  if (route.engine === 'wisp') {
    return {
      ...data, route: 'wisp',
      page: encoded({ ...decoded(data.page), route: 'wisp', title: data.title }),
      route_note: 'The web route is the Wisp engine. Page steps read and act with the engine helpers (web.open/read/text/eval and the network or cookie actions); clicks and fills by name need the Chrome connection.',
    };
  }
  const browserLabel = route.browser === 'edge' ? 'Microsoft Edge' : 'Chrome';
  // Never spawn a fresh `--auto-connect` daemon or accidentally auto-launch a local headless
  // Chrome inside a 4s read-only probe: require a verified live external-cdp session first.
  const info = inspectSession(binary, route.session, run);
  if (!isExternalBrowserConnected(info)) {
    return {
      ...data,
      route: 'desktop',
      route_note: `The saved ${browserLabel} daemon session is not connected, so page commands use the real mouse and keyboard. Run connect to restore the background route.`,
    };
  }
  try {
    // Reuse the verified live external-cdp session directly without passing `--auto-connect` again.
    const liveRoute = { ...route, flags: [] };
    claim(browser(binary, liveRoute, ROUTE_PROBE_MS, run), data);
    return { ...data, page: encoded({ ...decoded(data.page), route: 'web', title: data.title }), route: 'web' };
  } catch (err) {
    return { ...data, route: 'desktop', ...(err.message === NO_ANSWER
      ? { route_note: `The saved ${browserLabel} connection did not answer within ` + ROUTE_PROBE_MS / 1000 + ' s, so page commands use the real mouse and keyboard. Run connect to restore the background route.' }
      : {}) };
  }
}

function plainText(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-') && !/[\t\r\n]/.test(value);
}

function usable(command, values) {
  if (!ROUTED.has(command) || !values.page || DESKTOP_ONLY.some(key => values[key] !== undefined)) return false;
  if (command === 'type' || command === 'edit') return Boolean(values.field) && plainText(values.value);
  if (command === 'click') return Boolean(values.on) && !values.on.startsWith('-');
  return Boolean(values.link) !== Boolean(values.button) && !(values.link ?? values.button).startsWith('-');
}

function firstHit(attempts) {
  let last;
  for (const attempt of attempts) {
    try { return attempt(); } catch (err) {
      last = err;
      if (!MISS.test(err.message)) throw err;
    }
  }
  throw last;
}

function onField(ab, name, action, ...value) {
  return firstHit(['label', 'placeholder', 'near'].map(by => () => ab('find', by, name, action, ...value, '--exact')));
}

function press(ab, name, role) {
  const by = role ? [['role', role]] : [['text'], ['role', 'button'], ['role', 'link']];
  return firstHit(by.map(([kind, value]) => () => kind === 'text'
    ? ab('find', 'text', name, 'click', '--exact')
    : ab('find', 'role', value, 'click', '--name', name, '--exact')));
}

function delivery(receipt) {
  return receipt?.verified === true ? 'delivered_verified' : 'delivered_unverified';
}

function typeText(ab, { field, value, replace }) {
  onField(ab, field, 'click');
  if (replace) {
    ab('press', 'Control+a');
    ab('press', 'Delete');
  }
  ab('keyboard', 'type', value);
  const now = ab('eval', 'document.activeElement && document.activeElement.value').result;
  return typeof now === 'string' && (replace ? now === value : now.includes(value));
}

async function followControl(ab, saved, { page, link, button, 'expect-url': expected }) {
  const reply = press(ab, link ?? button, link ? 'link' : 'button');
  if (reply?.receipt?.effects?.new_tab) {
    throw Object.assign(new Error('Control already clicked. It opened a new tab. Run current to take it over.'),
      { code: 'ACTION_FAILED', disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } });
  }
  const until = Date.now() + NAVIGATION_WAIT_MS;
  do {
    const { url } = ab('get', 'url');
    if (url !== saved.url && (!expected || url === expected)) {
      const { title } = ab('get', 'title');
      return { page: encoded({ ...saved, url, title }), url, title, navigation: 'same-tab', route: 'web' };
    }
    await delay(100);
  } while (Date.now() < until);
  throw Object.assign(new Error('Control already clicked. The expected destination was not observed. Inspect current before repeating.'),
    { code: 'ACTION_FAILED', disposition: { delivery: 'delivered_unverified', retry: 'unsafe' }, page });
}

/**
 * Runs a page command over the connection. Returns undefined when this command
 * or this page has to use the desktop route instead.
 */
async function webPerform(binary, command, values) {
  if (!binary || !usable(command, values)) return undefined;
  const route = savedRoute();
  const saved = decoded(values.page);
  if (!route || saved?.route !== 'web') return undefined;
  const ab = browser(binary, route);
  try {
    claim(ab, saved);
  } catch {
    try { ab('tab', 'list'); } catch { return undefined; }
    throw new Error('The page navigated. Read it with current --page before acting.');
  }
  const { page, field, on, role } = values;
  switch (command) {
    case 'type':
      return { page, field, verified: typeText(ab, values), route: 'web' };
    case 'edit': {
      const reply = onField(ab, field, 'fill', values.value);
      return { page, url: saved.url, field, delivery: delivery(reply?.receipt), route: 'web' };
    }
    case 'click': {
      const reply = press(ab, on, role);
      const report = { page, on, delivery: delivery(reply?.receipt), route: 'web' };
      if (!values['expect-text']) return report;
      try {
        ab('wait', '--text', values['expect-text'], '--timeout', EXPECT_WAIT_MS);
        return { ...report, expected_text: values['expect-text'], verified: true };
      } catch {
        return { ...report, expected_text: values['expect-text'], verified: false };
      }
    }
    default:
      return followControl(ab, saved, values);
  }
}

/**
 * Flags for page commands that work in the user's running Chrome or Edge. They reuse
 * the connection `connect` opened, so Chrome asks for approval once, not once
 * per command family, and an Edge connect replays its saved CDP address.
 */
function chromeFlags() {
  const route = savedRoute();
  if (!route || route.engine === 'wisp') return ['--session', SESSION, '--auto-connect'];
  return ['--session', route.session, ...route.flags];
}

module.exports = {
  bidiTarget, connectTarget, connect, disconnect, webPerform, withRoute, usable, chromeFlags, routeFor, edgeCdpUrl,
  browserCallEnv, isPersistentBrowserCall, isSessionLive, inspectSession, isExternalBrowserConnected, sameRoute,
};
