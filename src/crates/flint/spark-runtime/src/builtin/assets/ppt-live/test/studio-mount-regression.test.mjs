import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const requireFromWebUi = createRequire(
  new URL('../../../../../../../../web-ui/package.json', import.meta.url),
);
const { JSDOM, VirtualConsole } = requireFromWebUi('jsdom');

function installDomGlobals(dom) {
  const prev = new Map();
  const assign = (key, value) => {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  assign('window', dom.window);
  assign('document', dom.window.document);
  assign('navigator', dom.window.navigator);
  assign('HTMLElement', dom.window.HTMLElement);
  assign('Element', dom.window.Element);
  assign('Node', dom.window.Node);
  assign('Event', dom.window.Event);
  assign('CustomEvent', dom.window.CustomEvent);
  assign('KeyboardEvent', dom.window.KeyboardEvent);
  assign('MutationObserver', dom.window.MutationObserver);
  assign('localStorage', dom.window.localStorage);
  assign('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  assign('requestAnimationFrame', (cb) => setTimeout(() => cb(Date.now()), 0));
  assign('cancelAnimationFrame', (id) => clearTimeout(id));

  return () => {
    for (const [key, desc] of prev.entries()) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
    dom.window.close();
  };
}

test('PPT Live v2 bundle mounts #root without React #185 loop and recovers stale legacy agentSession.id', async () => {
  const consoleErrors = [];
  const pageErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('error', (...args) => {
    consoleErrors.push(args.map((a) => String(a)).join(' '));
  });
  virtualConsole.on('jsdomError', (err) => {
    pageErrors.push(String(err?.stack || err));
  });

  const dom = new JSDOM(
    '<!DOCTYPE html><html lang="zh-CN"><body><div id="root" data-export-action="exportPptx"></div></body></html>',
    { url: 'http://spark.builtin-ppt-live.localhost/', virtualConsole },
  );

  // Seed legacy storage state matching pre-v2 Flint installs (bare UUID session id).
  const storageMap = new Map([
    [
      'pptLiveStudioStateV6',
      {
        schemaVersion: 7,
        title: '历史未命名稿件',
        slides: [],
        outline: [],
        agentSession: {
          id: '36c38b65-4609-4709-93eb-c7df7715b50f',
          runId: 'deck-legacy-1',
          skillKey: 'user::openbitfun-system::ppt-design',
          workspaceSubdir: 'decks/deck-legacy-1',
        },
        style: { colorMode: 'light', density: 'standard', fontFamily: 'sans' },
      },
    ],
  ]);

  const ensureCalls = [];
  const focusedSessions = [];
  const claimedComposers = [];

  dom.window.app = {
    appId: 'builtin-ppt-live',
    appDataDir: '/tmp/builtin-ppt-live',
    locale: 'zh-CN',
    storage: {
      get: async (key) => (storageMap.has(key) ? storageMap.get(key) : null),
      set: async (key, value) => {
        storageMap.set(key, value);
      },
    },
    agent: {
      ensureSession: async (opts) => {
        ensureCalls.push(opts);
        if (opts.sessionId && !opts.sessionId.startsWith('spark-')) {
          throw new Error('Unknown Spark session');
        }
        return {
          sessionId: opts.sessionId || 'spark-11111111-2222-4333-8444-555555555555',
          workspacePath: `/tmp/builtin-ppt-live/${opts.appDataWorkspace}`,
          created: !opts.sessionId,
        };
      },
      run: async () => ({ sessionId: 'spark-11111111-2222-4333-8444-555555555555', turnId: 't1' }),
      cancel: async () => {},
      turnText: async () => ({ text: '' }),
      cancelStaleRuns: async () => ({ cancelledRuns: 0 }),
      onEvent: () => {},
      offEvent: () => {},
    },
    chat: {
      claimComposer: (opts) => claimedComposers.push(opts),
      focusSession: async (sid) => focusedSessions.push(sid),
      clearSession: async () => {},
      onUserMessage: () => {},
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  };

  const restore = installDomGlobals(dom);
  try {
    const mod = await import(`../dist/ui.bundle.js?mount_test=${Date.now()}`);
    // Wait for React mount + hydrate() + ensureDeckAgentSession() retry cycle.
    await new Promise((resolve) => setTimeout(resolve, 250));

    assert.deepEqual(pageErrors, [], `unexpected JSDOM page errors: ${pageErrors.join('\n')}`);
    assert.equal(
      consoleErrors.some((msg) => /185|Maximum update depth/i.test(msg)),
      false,
      `React infinite render loop detected: ${consoleErrors.join('\n')}`,
    );

    const root = dom.window.document.getElementById('root');
    assert.ok(root.querySelector('.ppt-studio-root'), 'Studio root must render into #root');
    assert.ok(root.querySelector('.ppt-topbar'), 'TopBar must render');
    assert.ok(root.querySelector('.ppt-filmstrip'), 'Filmstrip must render');
    assert.ok(root.querySelector('.ppt-hero'), 'HeroComposer must render for empty deck');
    assert.ok(root.querySelector('.ppt-inspector'), 'InspectorSidebar must render');
    assert.ok(root.querySelector('.ppt-statusbar'), 'StatusBar must render');
    assert.equal(root.querySelector('.ppt-error-boundary'), null, 'ErrorBoundary must not trigger');

    // Verify selector referential stability for React 18 useSyncExternalStore.
    const { selectOrderedSlides, useDeckStore } = mod.pptLiveHostContract;
    const snapA = selectOrderedSlides(useDeckStore.getState());
    const snapB = selectOrderedSlides(useDeckStore.getState());
    assert.equal(snapA, snapB, 'selectOrderedSlides must return a stable reference for unchanged deck');

    // Verify stale bare-UUID legacy session was gracefully rebound without wiping deck title/workspace.
    assert.equal(ensureCalls.length, 2, 'should retry once without sessionId after Unknown Spark session');
    assert.equal(ensureCalls[0].sessionId, '36c38b65-4609-4709-93eb-c7df7715b50f');
    assert.equal(ensureCalls[1].sessionId, undefined);
    assert.equal(ensureCalls[1].appDataWorkspace, 'decks/deck-legacy-1');
    assert.deepEqual(focusedSessions, ['spark-11111111-2222-4333-8444-555555555555']);
    assert.equal(useDeckStore.getState().deck.title, '历史未命名稿件');
    assert.equal(
      useDeckStore.getState().deck.agentSession.id,
      'spark-11111111-2222-4333-8444-555555555555',
    );
    assert.equal(claimedComposers.length >= 1, true, 'should register host composer');

    // Verify mutating deck (adding a slide) updates ordered slides cleanly and renders StageCanvas.
    useDeckStore.getState().addSlide('cover-hero');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const snapC = selectOrderedSlides(useDeckStore.getState());
    const snapD = selectOrderedSlides(useDeckStore.getState());
    assert.equal(snapC.length, 1);
    assert.equal(snapC, snapD, 'selectOrderedSlides must stay stable after deck mutation');
    assert.notEqual(snapA, snapC, 'selectOrderedSlides must update when slides change');
    assert.ok(root.querySelector('.ir-slide-stage'), 'StageCanvas should render the added slide');
  } finally {
    restore();
  }
});
