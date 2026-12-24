'use strict';

/**
 * Microsoft Edge connect tests, on pure helpers and a temp LOCALAPPDATA tree:
 * no browser, no npm package, no network beyond the machine. Covers the
 * DevToolsActivePort reader, the connect target validation, the persisted Edge
 * route shape (and the unchanged legacy Chrome shape), the browser preference
 * plumbing, and the MCP argument mapping for browser "edge".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const webPage = require('../lib/web-page');
const prefs = require('../lib/prefs');
const { COMMAND_OPTIONS } = require('../lib/cli-options');
const { toArgv, TOOLS } = require('../lib/mcp-server');

const EDGE_PORT_DIR = join(tmpdir(), `slipwing-edge-test-${process.pid}`);

/** A temp LOCALAPPDATA whose Edge user data dir carries one DevToolsActivePort file. */
function seedEdgePort(content) {
  const user_data = join(EDGE_PORT_DIR, 'Microsoft', 'Edge', 'User Data');
  mkdirSync(user_data, { recursive: true });
  writeFileSync(join(user_data, 'DevToolsActivePort'), content);
  return EDGE_PORT_DIR;
}

test.after(() => { rmSync(EDGE_PORT_DIR, { recursive: true, force: true }); });

test('edgeCdpUrl reads the loopback ws endpoint Edge recorded', () => {
  const local = seedEdgePort('9333\n/devtools/browser/abc-123\n');
  assert.equal(webPage.edgeCdpUrl(local), 'ws://127.0.0.1:9333/devtools/browser/abc-123');
  assert.equal(webPage.edgeCdpUrl(seedEdgePort('9333\r\n/devtools/browser/x\r\n')), 'ws://127.0.0.1:9333/devtools/browser/x');
});

test('edgeCdpUrl refuses missing or malformed port files with actionable guidance', () => {
  const missing = join(EDGE_PORT_DIR, 'not-installed');
  for (const [local, content] of [[missing, undefined], [EDGE_PORT_DIR, 'garbage'], [EDGE_PORT_DIR, '0\n/devtools/browser/x'], [EDGE_PORT_DIR, '9333\nno-slash'], [EDGE_PORT_DIR, '70000\n/devtools/browser/x']]) {
    const seed = content === undefined ? undefined : seedEdgePort(content);
    assert.throws(() => webPage.edgeCdpUrl(seed ?? local), err => {
      assert.match(err.message, /edge:\/\/inspect\/#remote-debugging/);
      return true;
    });
  }
  assert.throws(() => webPage.edgeCdpUrl(undefined), /edge:\/\/inspect\/#remote-debugging/);
});

test('connectTarget takes chrome or edge only', () => {
  assert.equal(webPage.connectTarget(undefined), undefined);
  assert.equal(webPage.connectTarget('edge'), 'edge');
  assert.equal(webPage.connectTarget(' Edge '), 'edge');
  assert.equal(webPage.connectTarget('chrome'), 'chrome');
  assert.throws(() => webPage.connectTarget('clean'), /chrome or edge/);
  assert.throws(() => webPage.connectTarget('firefox'), /chrome or edge/);
});

test('routeFor persists browser "edge" and keeps the legacy Chrome shape', () => {
  assert.deepEqual(
    webPage.routeFor({ cdp: 'ws://127.0.0.1:9333/devtools/browser/e', browser: 'edge' }),
    { session: 'agent-desktop-web', browser: 'edge', flags: ['--cdp', 'ws://127.0.0.1:9333/devtools/browser/e', '--pin-tab'] },
  );
  const chrome = webPage.routeFor({ cdp: 'http://127.0.0.1:9222' });
  assert.deepEqual(chrome, { session: 'agent-desktop-web', flags: ['--cdp', 'http://127.0.0.1:9222', '--pin-tab'] });
  assert.equal('browser' in chrome, false, 'chrome keeps the legacy route without a browser field');
  assert.deepEqual(webPage.routeFor({}), { session: 'agent-desktop-web', flags: ['--auto-connect'] });
});

test('an Edge connect refuses a Wisp BiDi address instead of silently switching engines', async () => {
  // The Wisp BiDi selector matches ws://*/session; Edge's browser endpoint is ws://*/devtools/*.
  assert.equal(webPage.bidiTarget('ws://127.0.0.1:9333/devtools/browser/abc'), undefined);
  await assert.rejects(
    () => webPage.connect('unused-binary', { cdp: 'ws://127.0.0.1:9333/session', browser: 'edge' }),
    err => err.code === 'INVALID_ARGS' && /Wisp BiDi/.test(err.message),
  );
});

test('a Chrome connect refuses a Wisp BiDi address and ignores stale saved Wisp routes', async () => {
  await assert.rejects(
    () => webPage.connect('unused-binary', { cdp: 'ws://127.0.0.1:9333/session', browser: 'chrome' }),
    err => err.code === 'INVALID_ARGS' && /Wisp BiDi/.test(err.message),
  );
  const home = join(tmpdir(), `slipwing-chrome-stale-wisp-${process.pid}`);
  mkdirSync(home, { recursive: true });
  writeFileSync(
    `${home}-web-route.json`,
    JSON.stringify({ session: 'agent-desktop-web', engine: 'wisp', bidi: 'ws://127.0.0.1:19/session' }),
  );
  const prevHome = process.env.AGENT_DESKTOP_HOME;
  const prevWisp = process.env.FLINT_WISP_BIDI_URL;
  process.env.AGENT_DESKTOP_HOME = home;
  process.env.FLINT_WISP_BIDI_URL = 'ws://127.0.0.1:19/session';
  try {
    // 显式指定 browser: 'chrome' 时应走 Chrome 通道，而不是被残留 Wisp 路由拦截报 refused
    await assert.rejects(
      () => webPage.connect(undefined, { browser: 'chrome' }),
      err => !/Wisp engine/i.test(err.message) && /AGENT_BROWSER_BIN/.test(err.message),
    );
  } finally {
    if (prevHome === undefined) delete process.env.AGENT_DESKTOP_HOME;
    else process.env.AGENT_DESKTOP_HOME = prevHome;
    if (prevWisp === undefined) delete process.env.FLINT_WISP_BIDI_URL;
    else process.env.FLINT_WISP_BIDI_URL = prevWisp;
    rmSync(home, { recursive: true, force: true });
    rmSync(`${home}-web-route.json`, { force: true });
  }
});

test('workflow_connect MCP toArgv forwards explicit chrome and edge browsers while keeping bare connect', () => {
  const connectTool = TOOLS.find(tool => tool.name === 'workflow_connect');
  assert.ok(connectTool);
  assert.deepEqual(toArgv(connectTool, { browser: 'chrome' }).argv, ['connect', '--browser', 'chrome']);
  assert.deepEqual(toArgv(connectTool, { browser: 'edge' }).argv, ['connect', '--browser', 'edge']);
  assert.deepEqual(toArgv(connectTool, {}).argv, ['connect']);
});

test('prefs accept browser=edge and reject unknown browsers', () => {
  const home = join(tmpdir(), `slipwing-edge-describe-${process.pid}`);
  process.env.AGENT_DESKTOP_HOME = home;
  try {
    const settings = prefs.resolveSettings({ data: { everywhere: { browser: 'edge' } } });
    assert.equal(settings.browser.value, 'edge');
    assert.throws(() => prefs.resolveSettings({ data: { everywhere: { browser: 'firefox' } } }), /browser is one of/);
    // prefsCommand with no action is the read-only describe surface.
    const described = prefs.prefsCommand([], {});
    assert.ok(Object.hasOwn(described.browsers, 'edge'));
    assert.match(described.change, /browser=clean,chrome,edge,space/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    delete process.env.AGENT_DESKTOP_HOME;
  }
});

test('an edge browser preference runs scripts on the user\'s own browser channel', () => {
  const settings = prefs.resolveSettings({ data: { everywhere: { browser: 'edge' } } });
  assert.deepEqual(prefs.runnerOptions(settings, {}), { chrome: true });
  assert.deepEqual(prefs.runnerOptions(settings, { session: 'own' }), { session: 'own' });
});

test('prefs set browser=edge persists through the command surface', () => {
  const home = join(tmpdir(), `slipwing-edge-prefs-${process.pid}`);
  process.env.AGENT_DESKTOP_HOME = home;
  try {
    prefs.prefsCommand(['set', 'browser=edge'], { always: true });
    const saved = prefs.readPrefs().data.everywhere.browser;
    assert.equal(saved, 'edge');
  } finally {
    rmSync(home, { recursive: true, force: true });
    delete process.env.AGENT_DESKTOP_HOME;
  }
});

test('connect takes a --browser option', () => {
  assert.ok(COMMAND_OPTIONS.connect.includes('cdp'));
  assert.ok(COMMAND_OPTIONS.connect.includes('browser'));
});

test('the MCP server maps browser=edge for run and connect', () => {
  const connect = TOOLS.find(tool => tool.name === 'workflow_connect');
  const run = TOOLS.find(tool => tool.name === 'workflow_run');
  assert.deepEqual(toArgv(connect, { browser: 'edge' }).argv, ['connect', '--browser', 'edge']);
  assert.deepEqual(toArgv(connect, { cdp: 'ws://127.0.0.1:9333/devtools/browser/e', browser: 'edge' }).argv,
    ['connect', '--browser', 'edge', '--cdp', 'ws://127.0.0.1:9333/devtools/browser/e']);
  assert.deepEqual(toArgv(connect, {}).argv, ['connect']);
  const runArgv = toArgv(run, { script: 'await 1', browser: 'edge' }).argv;
  assert.ok(runArgv.includes('--chrome'), `edge run attaches the user's own browser channel: ${runArgv}`);
  const prefsTool = TOOLS.find(tool => tool.name === 'workflow_prefs_set');
  const prefsArgv = toArgv(prefsTool, { browser: 'edge', scope: 'always' }).argv;
  assert.ok(prefsArgv.includes('browser=edge'), `prefs set accepts edge: ${prefsArgv}`);
});
