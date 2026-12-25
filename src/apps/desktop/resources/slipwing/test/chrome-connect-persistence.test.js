'use strict';

/**
 * Regression tests for Chrome remote-debugging approval persistence:
 * 1. Persistent Chrome/Edge takeover calls (`agent-desktop-web`, `--auto-connect`, `--cdp`)
 *    always disable daemon idle auto-shutdown (`AGENT_BROWSER_IDLE_TIMEOUT_MS=0`) instead of
 *    inheriting Wisp's 3-minute default.
 * 2. Read-only `withRoute()` probes use side-effect-free `session info` and only reuse when
 *    a verified live `external-cdp` connection exists (never spawning `--auto-connect` or
 *    accidentally launching a local headless Chrome via bare `tab list`).
 * 3. `connect()` reuses an already-live external-cdp daemon for the same saved route without
 *    triggering another `--auto-connect` handshake, refuses to reuse an empty daemon or local
 *    headless Chrome, and closes any accidental local headless session before attaching.
 * 4. `createWeb({ liveTab: true })` grants the first Chrome command a full 120s attach timeout
 *    so approval handshakes are not killed prematurely at 30s.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const webPage = require('../lib/web-page');
const { createWeb } = require('../lib/script-web');

function withTempHome(prefix, fn) {
  const home = join(tmpdir(), `${prefix}-${process.pid}-${Date.now()}`);
  mkdirSync(home, { recursive: true });
  const prevHome = process.env.AGENT_DESKTOP_HOME;
  const prevWisp = process.env.FLINT_WISP_BIDI_URL;
  process.env.AGENT_DESKTOP_HOME = home;
  delete process.env.FLINT_WISP_BIDI_URL;
  const cleanup = () => {
    if (prevHome === undefined) delete process.env.AGENT_DESKTOP_HOME;
    else process.env.AGENT_DESKTOP_HOME = prevHome;
    if (prevWisp === undefined) delete process.env.FLINT_WISP_BIDI_URL;
    else process.env.FLINT_WISP_BIDI_URL = prevWisp;
    rmSync(home, { recursive: true, force: true });
    rmSync(`${home}-web-route.json`, { force: true });
  };
  try {
    const result = fn(home);
    if (result && typeof result.then === 'function') {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('browserCallEnv disables idle shutdown for Chrome/Edge takeover sessions and keeps Wisp timeout for clean sessions', () => {
  const baseEnv = { FLINT_WISP_IDLE_TIMEOUT_MS: '180000' };
  assert.equal(
    webPage.browserCallEnv(['--session', 'agent-desktop-web', '--auto-connect', '--json', 'tab', 'list'], baseEnv).AGENT_BROWSER_IDLE_TIMEOUT_MS,
    '0',
  );
  assert.equal(
    webPage.browserCallEnv(['--session', 'agent-desktop-web', '--json', 'tab', 'claim'], baseEnv).AGENT_BROWSER_IDLE_TIMEOUT_MS,
    '0',
  );
  assert.equal(
    webPage.browserCallEnv(['--session', 'custom', '--cdp', 'ws://127.0.0.1:9333/devtools/browser/1'], baseEnv).AGENT_BROWSER_IDLE_TIMEOUT_MS,
    '0',
  );
  assert.equal(
    webPage.browserCallEnv(['--session', 'agent-desktop-background', '--json', 'open', 'https://example.com'], baseEnv).AGENT_BROWSER_IDLE_TIMEOUT_MS,
    '180000',
  );
});

test('withRoute never triggers --auto-connect or tab claim when daemon is inactive or unattached', () => {
  for (const [label, infoReply] of [
    ['inactive', { active: false, runtime: null }],
    ['empty-shell', { active: true, runtime: { browserLaunched: false, browserConnected: false, connectionKind: null, externalConnection: false } }],
    ['accidental-local-headless', { active: true, runtime: { browserLaunched: true, browserConnected: true, connectionKind: 'local', externalConnection: false } }],
  ]) {
    withTempHome(`slipwing-withroute-${label}`, home => {
      writeFileSync(`${home}-web-route.json`, JSON.stringify({ session: 'agent-desktop-web', flags: ['--auto-connect'] }));
      const calls = [];
      const mockRun = (_bin, args) => {
        calls.push(args);
        if (args.includes('session') && args.includes('info')) return infoReply;
        throw new Error(`must not call ${args.join(' ')} for ${label}`);
      };
      const res = webPage.withRoute('mock-ab', { page: Buffer.from(JSON.stringify({ url: 'https://example.com' })).toString('base64url'), url: 'https://example.com', title: 'Example' }, mockRun);
      assert.equal(res.route, 'desktop');
      assert.match(res.route_note, /not connected/);
      assert.equal(calls.length, 1);
      assert.equal(calls.some(a => a.includes('--auto-connect')), false);
    });
  }
});

test('withRoute reuses live external-cdp agent-desktop-web daemon without passing --auto-connect', () => {
  withTempHome('slipwing-withroute-live', home => {
    writeFileSync(`${home}-web-route.json`, JSON.stringify({ session: 'agent-desktop-web', flags: ['--auto-connect'] }));
    const calls = [];
    const mockRun = (_bin, args) => {
      calls.push(args);
      if (args.includes('session') && args.includes('info')) {
        return { active: true, runtime: { browserLaunched: true, browserConnected: true, connectionKind: 'external-cdp', externalConnection: true, pageCount: 2 } };
      }
      if (args.includes('tab') && args.includes('claim')) return { ok: true };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };
    const res = webPage.withRoute('mock-ab', { page: Buffer.from(JSON.stringify({ url: 'https://example.com' })).toString('base64url'), url: 'https://example.com', title: 'Example' }, mockRun);
    assert.equal(res.route, 'web');
    assert.equal(calls.length, 2);
    assert.equal(calls.some(a => a.includes('--auto-connect')), false);
  });
});

test('connect reuses an already-live external-cdp Chrome daemon without re-sending --auto-connect', async () => {
  await withTempHome('slipwing-connect-reuse', async home => {
    writeFileSync(`${home}-web-route.json`, JSON.stringify({ session: 'agent-desktop-web', flags: ['--auto-connect'] }));
    const calls = [];
    const mockRun = (_bin, args) => {
      calls.push(args);
      if (args.includes('session') && args.includes('info')) {
        return { active: true, runtime: { browserLaunched: true, browserConnected: true, connectionKind: 'external-cdp', externalConnection: true, pageCount: 2 } };
      }
      if (args.includes('tab') && args.includes('list')) return { tabs: [{ id: '1' }, { id: '2' }] };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };
    const receipt = await webPage.connect('mock-ab', { browser: 'chrome' }, mockRun);
    assert.equal(receipt.connected, true);
    assert.equal(receipt.reused, true);
    assert.equal(receipt.tabs, 2);
    assert.equal(calls.some(a => a.includes('--auto-connect')), false);
  });
});

test('connect does NOT reuse an empty daemon shell (avoids auto-launching headless Chrome)', async () => {
  await withTempHome('slipwing-connect-empty-shell', async home => {
    writeFileSync(`${home}-web-route.json`, JSON.stringify({ session: 'agent-desktop-web', flags: ['--auto-connect'] }));
    const calls = [];
    const mockRun = (_bin, args) => {
      calls.push(args);
      if (args.includes('session') && args.includes('info')) {
        return { active: true, runtime: { browserLaunched: false, browserConnected: false, connectionKind: null, externalConnection: false, pageCount: 0 } };
      }
      if (args.includes('tab') && args.includes('list')) {
        assert.ok(args.includes('--auto-connect'), 'must pass --auto-connect instead of bare tab list');
        return { tabs: [{ id: '1' }] };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };
    const receipt = await webPage.connect('mock-ab', { browser: 'chrome' }, mockRun);
    assert.equal(receipt.connected, true);
    assert.equal(receipt.reused, undefined);
    assert.equal(receipt.tabs, 1);
  });
});

test('connect closes accidental local headless Chrome in agent-desktop-web before running --auto-connect', async () => {
  await withTempHome('slipwing-connect-cleanup-local', async home => {
    writeFileSync(`${home}-web-route.json`, JSON.stringify({ session: 'agent-desktop-web', flags: ['--auto-connect'] }));
    const calls = [];
    const mockRun = (_bin, args) => {
      calls.push(args);
      if (args.includes('session') && args.includes('info')) {
        return { active: true, runtime: { browserLaunched: true, browserConnected: true, connectionKind: 'local', externalConnection: false, pageCount: 1 } };
      }
      if (args.includes('close')) return { closed: true };
      if (args.includes('tab') && args.includes('list')) {
        assert.ok(args.includes('--auto-connect'));
        return { tabs: [{ id: '1' }, { id: '2' }, { id: '3' }] };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };
    const receipt = await webPage.connect('mock-ab', { browser: 'chrome' }, mockRun);
    assert.equal(receipt.connected, true);
    assert.equal(receipt.reused, undefined);
    assert.equal(receipt.tabs, 3);
    assert.equal(calls.length, 3);
    assert.ok(calls[1].includes('close'), 'must close accidental local browser before reconnecting');
    assert.ok(calls[2].includes('--auto-connect'));
  });
});

test('connect performs fresh --auto-connect handshake when daemon is not live', async () => {
  await withTempHome('slipwing-connect-fresh', async () => {
    const calls = [];
    const mockRun = (_bin, args) => {
      calls.push(args);
      if (args.includes('session') && args.includes('info')) return { active: false, runtime: null };
      if (args.includes('tab') && args.includes('list')) return { tabs: [{ id: '1' }] };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };
    const receipt = await webPage.connect('mock-ab', { browser: 'chrome' }, mockRun);
    assert.equal(receipt.connected, true);
    assert.equal(receipt.reused, undefined);
    assert.equal(receipt.tabs, 1);
    assert.equal(calls.some(a => a.includes('--auto-connect')), true);
  });
});

test('createWeb gives the first liveTab command at least 120s for Chrome approval, then restores normal timeout', async () => {
  await withTempHome('slipwing-livetab-timeout', async () => {
    const seen = [];
    const { web } = createWeb({
      liveTab: true,
      flags: ['--session', 'agent-desktop-web', '--auto-connect'],
      step: async (_name, _subject, run) => run(),
      call: async (args, options) => {
        seen.push({ args, timeout: options?.timeout });
        if (args.includes('url')) return { url: 'https://example.com' };
        if (args.includes('title')) return { title: 'Example' };
        return {};
      },
    });
    await web.url();
    await web.title();
    assert.equal(seen.length, 2);
    assert.ok(seen[0].timeout >= 120000, `first liveTab call timeout should be >= 120000ms, got ${seen[0].timeout}`);
    assert.equal(seen[1].timeout, undefined, 'subsequent calls after attach should use default timeout');
  });
});

test('createWeb attaches actionable suggestion when Chrome is waiting for remote-debugging approval', async () => {
  await withTempHome('slipwing-livetab-approval-err', async () => {
    const { web } = createWeb({
      liveTab: true,
      flags: ['--session', 'agent-desktop-web', '--auto-connect'],
      step: async (_name, _subject, run) => run(),
      call: async () => {
        throw new Error('Auto-launch failed: Chrome is waiting for remote-debugging approval on port 9222. Approve the prompt in Chrome and retry.');
      },
    });
    await assert.rejects(
      () => web.url(),
      err => /waiting for remote-debugging approval/i.test(err.message) && /Approve the remote-debugging prompt/i.test(err.suggestion ?? ''),
    );
  });
});
