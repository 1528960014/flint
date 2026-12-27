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

test('an explicit --browser chrome is not hijacked by a stale saved Wisp route or env', async () => {
  const home = join(tmpdir(), `slipwing-chrome-not-wisp-${process.pid}`);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '-web-route.json'), JSON.stringify({ session: 'agent-desktop-web', engine: 'wisp', bidi: 'ws://127.0.0.1:59999/session' }), 'utf8');
  const prevHome = process.env.AGENT_DESKTOP_HOME;
  const prevWisp = process.env.FLINT_WISP_BIDI_URL;
  process.env.AGENT_DESKTOP_HOME = home;
  process.env.FLINT_WISP_BIDI_URL = 'ws://127.0.0.1:59999/session';
  try {
    // No agent-browser binary is needed to prove the Wisp branch was skipped:
    // falling through to the Chrome channel reports the missing binary instead
    // of refusing the dead Wisp endpoint.
    await assert.rejects(() => webPage.connect(undefined, { browser: 'chrome' }), /AGENT_BROWSER_BIN/);
    await assert.rejects(
      () => webPage.connect(undefined, { browser: 'chrome', cdp: 'ws://127.0.0.1:59999/session' }),
      err => err.code === 'INVALID_ARGS' && /Wisp BiDi/.test(err.message),
    );
    // A bare connect still uses the implicit Wisp fallback.
    await assert.rejects(() => webPage.connect(undefined, {}), err => !/AGENT_BROWSER_BIN/.test(err.message));
  } finally {
    if (prevHome === undefined) delete process.env.AGENT_DESKTOP_HOME; else process.env.AGENT_DESKTOP_HOME = prevHome;
    if (prevWisp === undefined) delete process.env.FLINT_WISP_BIDI_URL; else process.env.FLINT_WISP_BIDI_URL = prevWisp;
    rmSync(home, { recursive: true, force: true });
  }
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

test('an edge browser preference preserves browser identity for the runner', () => {
  const settings = prefs.resolveSettings({ data: { everywhere: { browser: 'edge' } } });
  assert.deepEqual(prefs.runnerOptions(settings, {}), { browser: 'edge' });
  assert.deepEqual(prefs.runnerOptions(settings, { browser: 'clean' }), { browser: 'clean' });
  assert.deepEqual(prefs.runnerOptions(settings, { session: 'own' }), { session: 'own' });
  const chromeSettings = prefs.resolveSettings({ data: { everywhere: { browser: 'chrome' } } });
  assert.deepEqual(prefs.runnerOptions(chromeSettings, {}), { browser: 'chrome' });
  assert.deepEqual(prefs.runnerOptions(chromeSettings, { browser: 'clean' }), { browser: 'clean' });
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

test('connect, run, and routine take a --browser option', () => {
  assert.ok(COMMAND_OPTIONS.connect.includes('cdp'));
  assert.ok(COMMAND_OPTIONS.connect.includes('browser'));
  assert.ok(COMMAND_OPTIONS.run.includes('browser'));
  assert.ok(COMMAND_OPTIONS.routine.includes('browser'));
});

test('the MCP server preserves explicit chrome and edge targets for connect, run, and routine', () => {
  const connect = TOOLS.find(tool => tool.name === 'workflow_connect');
  const run = TOOLS.find(tool => tool.name === 'workflow_run');
  const routine = TOOLS.find(tool => tool.name === 'workflow_routine_run');
  assert.deepEqual(toArgv(connect, { browser: 'edge' }).argv, ['connect', '--browser', 'edge']);
  assert.deepEqual(toArgv(connect, { browser: 'chrome' }).argv, ['connect', '--browser', 'chrome']);
  assert.deepEqual(toArgv(connect, { cdp: 'ws://127.0.0.1:9333/devtools/browser/e', browser: 'edge' }).argv,
    ['connect', '--browser', 'edge', '--cdp', 'ws://127.0.0.1:9333/devtools/browser/e']);
  assert.deepEqual(toArgv(connect, {}).argv, ['connect']);
  const runEdge = toArgv(run, { script: 'await 1', browser: 'edge' }).argv;
  assert.ok(runEdge.includes('--browser') && runEdge.includes('edge') && !runEdge.includes('--chrome'), `edge run preserves target: ${runEdge}`);
  const runChrome = toArgv(run, { script: 'await 1', browser: 'chrome' }).argv;
  assert.ok(runChrome.includes('--browser') && runChrome.includes('chrome') && !runChrome.includes('--chrome'), `chrome run preserves target: ${runChrome}`);
  const runClean = toArgv(run, { script: 'await 1', browser: 'clean' }).argv;
  assert.ok(runClean.includes('--browser') && runClean.includes('clean') && !runClean.includes('--chrome'), `clean run preserves target: ${runClean}`);
  const routineEdge = toArgv(routine, { name: 'demo', browser: 'edge' }).argv;
  assert.ok(routineEdge.includes('--browser') && routineEdge.includes('edge'), `edge routine preserves target: ${routineEdge}`);
  const routineClean = toArgv(routine, { name: 'demo', browser: 'clean' }).argv;
  assert.ok(routineClean.includes('--browser') && routineClean.includes('clean'), `clean routine preserves target: ${routineClean}`);
  const prefsTool = TOOLS.find(tool => tool.name === 'workflow_prefs_set');
  const prefsArgv = toArgv(prefsTool, { browser: 'edge', scope: 'always' }).argv;
  assert.ok(prefsArgv.includes('browser=edge'), `prefs set accepts edge: ${prefsArgv}`);
});

test('chromeFlags rejects missing, Wisp, and cross-browser mismatched routes for explicit targets', () => {
  const home = join(tmpdir(), `slipwing-cross-route-${process.pid}`);
  mkdirSync(home, { recursive: true });
  const prevHome = process.env.AGENT_DESKTOP_HOME;
  process.env.AGENT_DESKTOP_HOME = home;
  const routeFile = home + '-web-route.json';
  try {
    // 缺路由必须拒错，不自动回落 --auto-connect
    assert.throws(() => webPage.chromeFlags('edge'), /No saved edge route/);
    assert.throws(() => webPage.chromeFlags('chrome'), /No saved chrome route/);

    // Wisp 路由不得被当作 Chrome/Edge
    writeFileSync(routeFile, JSON.stringify({ session: 'agent-desktop-web', engine: 'wisp', bidi: 'ws://127.0.0.1:59999/session' }), 'utf8');
    assert.throws(() => webPage.chromeFlags('edge'), /Wisp engine route/);
    assert.throws(() => webPage.chromeFlags('chrome'), /Wisp engine route/);

    // 已连 Chrome 时指定 Edge 必须拒错
    writeFileSync(routeFile, JSON.stringify({ session: 'agent-desktop-web', flags: ['--auto-connect'] }), 'utf8');
    assert.throws(() => webPage.chromeFlags('edge'), /targets chrome, not edge/);
    assert.deepEqual(webPage.chromeFlags('chrome'), ['--session', 'agent-desktop-web', '--auto-connect']);

    // 已连 Edge 时指定 Chrome 必须拒错
    writeFileSync(routeFile, JSON.stringify({ session: 'agent-desktop-web', browser: 'edge', flags: ['--cdp', 'ws://127.0.0.1:9333/devtools/browser/e'] }), 'utf8');
    assert.throws(() => webPage.chromeFlags('chrome'), /targets edge, not chrome/);
    assert.deepEqual(webPage.chromeFlags('edge'), ['--session', 'agent-desktop-web', '--cdp', 'ws://127.0.0.1:9333/devtools/browser/e']);
  } finally {
    if (prevHome === undefined) delete process.env.AGENT_DESKTOP_HOME; else process.env.AGENT_DESKTOP_HOME = prevHome;
    rmSync(routeFile, { force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('createWeb with liveTab ignores FLINT_WISP_BIDI_URL and calls agent-browser with saved target flags', async () => {
  const { createWeb } = require('../lib/script-web');
  const prevWisp = process.env.FLINT_WISP_BIDI_URL;
  process.env.FLINT_WISP_BIDI_URL = 'ws://127.0.0.1:59999/session';
  const calls = [];
  try {
    const { web } = createWeb({
      call: async args => { calls.push(args); return { result: 'ok' }; },
      step: async (_action, _detail, fn) => fn(),
      warn: () => {},
      flags: ['--session', 'agent-desktop-web', '--cdp', 'ws://127.0.0.1:9333/devtools/browser/e'],
      liveTab: true,
    });
    const out = await web.eval('1+1');
    assert.equal(out, 'ok');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('ws://127.0.0.1:9333/devtools/browser/e'), `expected Edge CDP flag in ${calls[0]}`);
  } finally {
    if (prevWisp === undefined) delete process.env.FLINT_WISP_BIDI_URL; else process.env.FLINT_WISP_BIDI_URL = prevWisp;
  }
});

function runWorkflowCli(args, envExtra = {}) {
  const { spawnSync } = require('node:child_process');
  const workflowPath = join(__dirname, '..', 'bin', 'workflow.js');
  return spawnSync(process.execPath, [workflowPath, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, ...envExtra },
  });
}

function seedSlipwingCliFixture(prefix, { defaultBrowser = 'edge', route } = {}) {
  const { readFileSync } = require('node:fs');
  const home = join(tmpdir(), `${prefix}-${process.pid}-${Date.now()}`);
  const stateDir = join(home, 'state');
  const jobsDir = join(home, 'jobs');
  const routinesDir = join(home, 'routines');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(jobsDir, { recursive: true });
  mkdirSync(routinesDir, { recursive: true });
  writeFileSync(join(home, 'preferences.json'), JSON.stringify({
    everywhere: { browser: defaultBrowser },
    projects: {},
    routines: {},
  }), 'utf8');
  if (route) {
    writeFileSync(home + '-web-route.json', JSON.stringify(route), 'utf8');
  }
  const scriptFile = join(home, 'noop.js');
  writeFileSync(scriptFile, 'return { ran: true };\n', 'utf8');
  const fakeBrowserLog = join(home, 'browser-calls.jsonl');
  const fakeBrowser = join(home, process.platform === 'win32' ? 'fake-browser.cmd' : 'fake-browser.js');
  const fakeBrowserCode = [
    'const fs = require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(fakeBrowserLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    'console.log(JSON.stringify({ success: true, data: { result: "ok", tabs: [] } }));',
  ].join('\n');
  if (process.platform === 'win32') {
    const jsPath = join(home, 'fake-browser.js');
    writeFileSync(jsPath, fakeBrowserCode, 'utf8');
    writeFileSync(fakeBrowser, `@"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
  } else {
    writeFileSync(fakeBrowser, `#!/usr/bin/env node\n${fakeBrowserCode}\n`, { encoding: 'utf8', mode: 0o755 });
  }
  const routineName = 'demo';
  const routineDir = join(home, 'routines', routineName);
  mkdirSync(routineDir, { recursive: true });
  writeFileSync(join(routineDir, 'script.js'), 'return { ran: "routine" };\n', 'utf8');
  writeFileSync(join(routineDir, 'routine.json'), JSON.stringify({
    name: routineName,
    about: 'demo',
    params: [],
    status: 'candidate',
    successes: 1,
    failures: 0,
    input: false,
    finals: [],
    apps: [],
    hosts: [],
    steps: [],
    seen: {},
    pinned: {},
    version: 1,
  }), 'utf8');
  return {
    home,
    scriptFile,
    fakeBrowser,
    fakeBrowserLog,
    readBrowserCalls: () => {
      try {
        return readFileSync(fakeBrowserLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      } catch {
        return [];
      }
    },
    cleanup: () => {
      rmSync(home + '-web-route.json', { force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('explicit clean browser overrides default edge preference for run, routine, and detach', () => {
  const { readFileSync } = require('node:fs');
  const fx = seedSlipwingCliFixture('slipwing-clean-override', {
    defaultBrowser: 'edge',
    route: { session: 'agent-desktop-web', browser: 'edge', flags: ['--cdp', 'ws://127.0.0.1:9333/devtools/browser/e'] },
  });
  const env = {
    AGENT_DESKTOP_HOME: fx.home,
    AGENT_BROWSER_BIN: fx.fakeBrowser,
    FLINT_WISP_BIDI_URL: '',
  };
  try {
    // prefs.resolveSettings: explicit clean overrides saved edge everywhere default
    const resolved = prefs.resolveSettings({
      request: { browser: 'clean' },
      data: { everywhere: { browser: 'edge' }, projects: {}, routines: {} },
    });
    assert.equal(resolved.browser.value, 'clean');
    assert.equal(resolved.browser.from, 'request');

    // Direct CLI run with --browser clean ignores saved Edge route and never emits --cdp edge
    const runRes = runWorkflowCli(['run', '--file', fx.scriptFile, '--browser', 'clean'], env);
    assert.equal(runRes.status, 0, `run --browser clean failed: ${runRes.stdout} ${runRes.stderr}`);
    const runReply = JSON.parse(runRes.stdout.trim());
    assert.equal(runReply.ok, true);
    assert.equal(runReply.data.browser, undefined);
    const runCalls = fx.readBrowserCalls();
    assert.ok(runCalls.every(argv => !argv.includes('ws://127.0.0.1:9333/devtools/browser/e')), `Edge route leaked into clean run: ${JSON.stringify(runCalls)}`);

    // Detach for run preserves browser=clean in start.json and never turns into edge
    const detachRun = runWorkflowCli(['run', '--file', fx.scriptFile, '--browser', 'clean', '--detach'], env);
    assert.equal(detachRun.status, 0, `detach run failed: ${detachRun.stdout} ${detachRun.stderr}`);
    const detachRunReply = JSON.parse(detachRun.stdout.trim());
    assert.ok(detachRunReply.data.id, `expected job id in ${detachRun.stdout}`);
    const startRun = JSON.parse(readFileSync(join(fx.home, 'host', 'jobs', detachRunReply.data.id, 'start.json'), 'utf8'));
    assert.equal(startRun.values.browser, 'clean');
    assert.equal(startRun.values.chrome, undefined);

    // Detach for routine preserves browser=clean in start.json and never turns into edge
    const detachRoutine = runWorkflowCli(['routine', 'run', 'demo', '--browser', 'clean', '--detach'], env);
    assert.equal(detachRoutine.status, 0, `detach routine failed: ${detachRoutine.stdout} ${detachRoutine.stderr}`);
    const detachRoutineReply = JSON.parse(detachRoutine.stdout.trim());
    assert.ok(detachRoutineReply.data.id, `expected job id in ${detachRoutine.stdout}`);
    const startRoutine = JSON.parse(readFileSync(join(fx.home, 'host', 'jobs', detachRoutineReply.data.id, 'start.json'), 'utf8'));
    assert.equal(startRoutine.values.browser, 'clean');
    assert.equal(startRoutine.values.chrome, undefined);

    // Routine run with --browser clean succeeds without leaking Edge CDP
    const routineRes = runWorkflowCli(['routine', 'run', 'demo', '--browser', 'clean'], env);
    assert.equal(routineRes.status, 0, `routine --browser clean failed: ${routineRes.stdout} ${routineRes.stderr}`);
    assert.equal(JSON.parse(routineRes.stdout.trim()).ok, true);
  } finally {
    runWorkflowCli(['host', 'stop'], env);
    fx.cleanup();
  }
});

test('edge in watch or record mode is rejected before any browser action', () => {
  const fx = seedSlipwingCliFixture('slipwing-edge-screen', {
    defaultBrowser: 'edge',
    route: { session: 'agent-desktop-web', browser: 'edge', flags: ['--cdp', 'ws://127.0.0.1:9333/devtools/browser/e'] },
  });
  const env = { AGENT_DESKTOP_HOME: fx.home, AGENT_BROWSER_BIN: fx.fakeBrowser };
  try {
    for (const args of [
      ['run', '--file', fx.scriptFile, '--browser', 'edge', '--mode', 'watch'],
      ['run', '--file', fx.scriptFile, '--browser', 'edge', '--mode', 'record'],
      ['run', '--file', fx.scriptFile, '--mode', 'watch'],
      ['routine', 'run', 'demo', '--mode', 'record'],
    ]) {
      const res = runWorkflowCli(args, env);
      assert.notEqual(res.status, 0, `expected rejection for ${args.join(' ')}`);
      const errReply = JSON.parse((res.stderr || res.stdout).trim());
      assert.match(errReply.error, /Edge is not supported in watch\/record/);
    }
    assert.equal(fx.readBrowserCalls().length, 0, 'no browser action may run when edge + watch/record is rejected');
  } finally {
    fx.cleanup();
  }
});

test('legacy --chrome rejects saved Edge route and conflicting --browser flags', () => {
  const fx = seedSlipwingCliFixture('slipwing-legacy-chrome', {
    defaultBrowser: 'edge',
    route: { session: 'agent-desktop-web', browser: 'edge', flags: ['--cdp', 'ws://127.0.0.1:9333/devtools/browser/e'] },
  });
  const env = { AGENT_DESKTOP_HOME: fx.home, AGENT_BROWSER_BIN: fx.fakeBrowser };
  try {
    for (const args of [
      ['run', '--file', fx.scriptFile, '--chrome'],
      ['routine', 'run', 'demo', '--chrome'],
    ]) {
      const res = runWorkflowCli(args, env);
      assert.notEqual(res.status, 0, `expected Edge route rejection for ${args.join(' ')}`);
      const errReply = JSON.parse((res.stderr || res.stdout).trim());
      assert.match(errReply.error, /targets edge, not chrome/);
    }
    for (const args of [
      ['run', '--file', fx.scriptFile, '--chrome', '--browser', 'edge'],
      ['run', '--file', fx.scriptFile, '--chrome', '--browser', 'clean'],
    ]) {
      const res = runWorkflowCli(args, env);
      assert.notEqual(res.status, 0, `expected conflict rejection for ${args.join(' ')}`);
      const errReply = JSON.parse((res.stderr || res.stdout).trim());
      assert.match(errReply.error, /Conflicting browser flags/);
    }
    assert.equal(fx.readBrowserCalls().length, 0, 'no browser action may run on rejected --chrome flags');
  } finally {
    fx.cleanup();
  }
});
