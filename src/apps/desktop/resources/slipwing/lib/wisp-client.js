'use strict';

/**
 * High-level zero-dependency Wisp BiDi helper for standalone Node 22+ scripts
 * (works with both `require(...)` and ESM `import(...)`).
 *
 * Agents running long batch jobs via `job_start` should use this helper instead
 * of hand-writing raw WebDriver BiDi WebSocket clients:
 *   const { withPage } = require('<wispHelperPath>');
 *   await withPage('ws://127.0.0.1:PORT/session', async page => {
 *     await page.navigate('https://example.com');
 *     const title = await page.eval('document.title');
 *     return title;
 *   });
 */

const { existsSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { WispBiDi, parseWispUrl, resolveWispUrl, savedWispRoute } = require('./wisp-bidi');
const wispHttp = require('./wisp-http');

function defaultFlintSlipwingHomes(env = process.env) {
  const candidates = [];
  if (env.AGENT_DESKTOP_HOME) candidates.push(env.AGENT_DESKTOP_HOME);
  if (env.APPDATA) candidates.push(join(env.APPDATA, 'flint', 'data', 'slipwing'));
  if (process.platform === 'darwin') {
    candidates.push(join(homedir(), 'Library', 'Application Support', 'flint', 'data', 'slipwing'));
  }
  const xdg = env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  candidates.push(join(xdg, 'flint', 'data', 'slipwing'));
  candidates.push(join(homedir(), '.agent-desktop'));
  return candidates;
}

/**
 * Resolves a Camoufox BiDi URL from an explicit argument, a numeric port,
 * `AGENT_DESKTOP_HOME`, Flint's default saved route, or `FLINT_WISP_BIDI_URL`.
 */
function resolveEndpoint(target, env = process.env) {
  if (typeof target === 'number' && Number.isInteger(target) && target > 0 && target <= 65535) {
    return parseWispUrl(`ws://127.0.0.1:${target}/session`, env);
  }
  if (typeof target === 'string' && /^\d{1,5}$/.test(target.trim())) {
    const port = Number(target.trim());
    if (port > 0 && port <= 65535) return parseWispUrl(`ws://127.0.0.1:${port}/session`, env);
  }
  if (typeof target === 'string' && target.trim()) {
    return parseWispUrl(target, env);
  }
  // 独立 Wisp 客户端显式请求 Wisp 引擎，不受已保存 Chrome/Edge 路由屏蔽
  const direct = resolveWispUrl(env, { ignoreNonWispRoute: true });
  if (direct) return direct;
  for (const home of defaultFlintSlipwingHomes(env)) {
    if (!existsSync(home + '-web-route.json')) continue;
    const found = savedWispRoute(home);
    if (found) return found;
  }
  throw new Error(
    'No Camoufox Wisp BiDi URL found. Launch a profile via fingerprint_browser_launch first, or pass ws://127.0.0.1:<port>/session (or the port number) to connect().'
  );
}

/**
 * Connects to a running Camoufox Wisp BiDi endpoint and returns a plain-JS page handle.
 * Always call `await page.close()` when done (or prefer `withPage(...)`) so the single
 * WebDriver BiDi session slot is released cleanly.
 */
async function connect(targetOrOptions, maybeOptions = {}) {
  const isOpts = targetOrOptions && typeof targetOrOptions === 'object';
  const target = isOpts ? targetOrOptions.url ?? targetOrOptions.port : targetOrOptions;
  const opts = isOpts ? targetOrOptions : maybeOptions;
  const url = resolveEndpoint(target, opts.env ?? process.env);

  const client = new WispBiDi({
    url,
    idleTimeoutMs: opts.idleTimeoutMs ?? 0,
    connectTimeoutMs: opts.connectTimeoutMs,
    commandTimeoutMs: opts.commandTimeoutMs,
  });
  try {
    await client.ensure();
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }

  const page = {
    url: () => client.currentUrl(),
    bidiUrl: url,
    raw: client,
    ensure: () => client.ensure(),
    info: () => client.info(),
    tabList: () => client.tabList(),
    useTab: match => client.useTab(match),
    newTab: tabUrl => client.newTab(tabUrl),
    navigate: (navUrl, navOpts) => client.navigate(navUrl, navOpts),
    eval: (expression, evalOpts) => client.evaluate(expression, evalOpts),
    evaluate: (expression, evalOpts) => client.evaluate(expression, evalOpts),
    call: (fn, args = [], callOpts) => client.callFunction(typeof fn === 'function' ? fn.toString() : fn, args, callOpts),
    title: () => client.evaluate('document.title'),
    screenshot: shotOpts => client.screenshot(shotOpts),
    cookies: () => client.cookies(),
    identity: () => client.identity(),
    setResourcePolicy: policy => client.setResourcePolicy(policy),
    tapStart: tapOpts => client.tapStart(tapOpts),
    tapRead: tapOpts => client.tapRead(tapOpts),
    tapClear: () => client.tapClear(),
    tapStop: () => client.tapStop(),
    async fetchJson(reqUrl, reqOpts = {}) {
      const id = await client.identity();
      return wispHttp.fetchJson({ ...id, ...reqOpts, url: reqUrl });
    },
    async download(reqUrl, dir, reqOpts = {}) {
      const id = await client.identity();
      return wispHttp.download({ ...id, ...reqOpts, url: reqUrl, dir });
    },
    close: () => client.close(),
  };

  return page;
}

/**
 * Opens a managed Wisp BiDi session, runs `fn(page)`, and guarantees `page.close()`
 * on normal completion, thrown errors, or SIGINT/SIGTERM so Camoufox's single BiDi
 * session slot never deadlocks.
 */
async function withPage(targetOrFn, maybeFnOrOptions, maybeFn) {
  let target;
  let opts = {};
  let fn;
  if (typeof targetOrFn === 'function') {
    fn = targetOrFn;
  } else if (typeof maybeFnOrOptions === 'function') {
    target = targetOrFn;
    fn = maybeFnOrOptions;
  } else {
    target = targetOrFn;
    opts = maybeFnOrOptions ?? {};
    fn = maybeFn;
  }
  if (typeof fn !== 'function') {
    throw new Error('withPage requires a callback function: withPage(bidiUrl?, async page => { ... }).');
  }

  const page = await connect(target, opts);
  let closed = false;
  const safeClose = async () => {
    if (closed) return;
    closed = true;
    await page.close().catch(() => {});
  };
  const onSignal = () => {
    void safeClose().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await fn(page);
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await safeClose();
  }
}

module.exports = {
  connect,
  withPage,
  resolveEndpoint,
};
