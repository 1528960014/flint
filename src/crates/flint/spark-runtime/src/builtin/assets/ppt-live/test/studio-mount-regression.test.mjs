import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const requireFromWebUi = createRequire(
  new URL('../../../../../../../../web-ui/package.json', import.meta.url),
);
const { JSDOM, VirtualConsole } = requireFromWebUi('jsdom');

// Mount, storage hydration and the host handshake run on separate event-loop turns.
// Wait for the observable result, not for a particular runner's render speed.
async function waitForStudio(ready, milestone) {
  const deadline = performance.now() + 5000;
  while (!ready()) {
    assert.ok(performance.now() < deadline, `Studio did not reach ${milestone}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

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
    await waitForStudio(() => focusedSessions.length > 0, 'legacy session focus');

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
    await waitForStudio(() => root.querySelector('.ir-slide-stage'), 'added slide render');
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

test('PPT Live v2 handles host sourceEvent dialog-turn-* protocol, early events before call resolves, and 0-output warning without os error 2 spam', async () => {
  const dom = new JSDOM(
    '<!DOCTYPE html><html lang="zh-CN"><body><div id="root" data-export-action="exportPptx"></div></body></html>',
    { url: 'http://spark.builtin-ppt-live.localhost/' },
  );

  const agentListeners = new Set();
  const emitAgentEvent = (ev) => {
    for (const fn of agentListeners) fn(ev);
  };

  const sessionId = 'spark-22222222-3333-4444-8555-666666666666';
  const workspaceSubdir = 'decks/project-test-proto';
  const files = new Map();
  let readFileCalls = 0;
  let readdirCalls = 0;
  let runBehavior = 'early-complete-with-outline';
  let callCount = 0;
  let focusedSession;

  dom.window.app = {
    appId: 'builtin-ppt-live',
    appDataDir: '/tmp/builtin-ppt-live',
    locale: 'zh-CN',
    storage: {
      get: async () => null,
      set: async () => {},
    },
    fs: {
      readdir: async (dirPath) => {
        readdirCalls += 1;
        const prefix = `${dirPath.replace(/\/+$/, '')}/`;
        const entries = new Map();
        for (const key of files.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          const slashIdx = rest.indexOf('/');
          if (slashIdx === -1) {
            entries.set(rest, { name: rest, path: key, isDirectory: false });
          } else {
            const sub = rest.slice(0, slashIdx);
            entries.set(sub, { name: sub, path: `${prefix}${sub}`, isDirectory: true });
          }
        }
        return [...entries.values()];
      },
      readFile: async (fullPath) => {
        readFileCalls += 1;
        if (!files.has(fullPath)) {
          throw new Error(`Filesystem operation failed: os error 2 (${fullPath})`);
        }
        return files.get(fullPath);
      },
      writeFile: async (fullPath, data) => {
        files.set(fullPath, String(data));
      },
      mkdir: async () => {},
    },
    agent: {
      ensureSession: async (opts) => ({
        sessionId: opts.sessionId || sessionId,
        workspacePath: `/tmp/builtin-ppt-live/${opts.appDataWorkspace || workspaceSubdir}`,
        created: !opts.sessionId,
      }),
      run: async (_prompt, opts) => {
        callCount += 1;
        const turnId = opts.runId || `turn-${callCount}`;
        if (runBehavior === 'early-complete-with-outline') {
          // Simulate host writing project.json + emitting tool-event & dialog-turn-completed
          // BEFORE agent.run Promise resolves (the subscribe-after-call race condition).
          const rootDir = `/tmp/builtin-ppt-live/${opts.appDataWorkspace}`;
          files.set(
            `${rootDir}/project.json`,
            JSON.stringify({
              schemaVersion: 2,
              id: 'deck-proto-1',
              language: 'zh-CN',
              aspectRatio: '16:9',
              title: '协议回归测试稿',
              status: 'outline_ready',
              theme: {
                presetId: 'clean-business',
                colorMode: 'light',
                density: 'standard',
                surfaceStyle: 'flat',
                radius: 'sm',
              },
              imageMode: 'typography',
              outline: [
                { id: 'o1', slide_id: 'slide-01', title: '第一页封面', bullets: ['核心要点'], layoutHint: 'cover-hero' },
              ],
              slide_order: ['slide-01'],
            }),
          );
          emitAgentEvent({
            sourceEvent: 'tool-event',
            sessionId,
            turnId,
            toolEvent: { type: 'Completed', tool_name: 'Write' },
          });
          emitAgentEvent({
            sourceEvent: 'dialog-turn-completed',
            sessionId,
            turnId,
          });
          return { sessionId, turnId, actionRunId: turnId };
        }
        if (runBehavior === 'zero-output') {
          setTimeout(() => {
            emitAgentEvent({
              sourceEvent: 'text-chunk',
              sessionId,
              turnId,
              text: '<write_file>raw xml without tool call</write_file>',
            });
            emitAgentEvent({
              sourceEvent: 'dialog-turn-completed',
              sessionId,
              turnId,
            });
          }, 20);
          return { sessionId, turnId, actionRunId: turnId };
        }
        if (runBehavior === 'failed') {
          setTimeout(() => {
            emitAgentEvent({
              sourceEvent: 'dialog-turn-failed',
              sessionId,
              turnId,
              error: 'Model endpoint unavailable',
            });
          }, 15);
          return { sessionId, turnId, actionRunId: turnId };
        }
        if (runBehavior === 'cancelled') {
          setTimeout(() => {
            emitAgentEvent({
              sourceEvent: 'dialog-turn-cancelled',
              sessionId,
              turnId,
            });
          }, 15);
          return { sessionId, turnId, actionRunId: turnId };
        }
        return { sessionId, turnId, actionRunId: turnId };
      },
      cancel: async () => {},
      turnText: async () => ({ text: '<write_file>raw xml without tool call</write_file>' }),
      cancelStaleRuns: async () => ({ cancelledRuns: 0 }),
      onEvent: (fn) => agentListeners.add(fn),
      offEvent: (fn) => agentListeners.delete(fn),
    },
    chat: {
      claimComposer: () => {},
      focusSession: async (id) => { focusedSession = id; },
      clearSession: async () => {},
      onUserMessage: () => {},
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };

  const restore = installDomGlobals(dom);
  try {
    const mod = await import(`../dist/ui.bundle.js?proto_test=${Date.now()}`);
    await waitForStudio(() => focusedSession === sessionId, 'initial session focus');
    const { runCoworkDeckGeneration, useDeckStore, normalizeBackendEvent } = mod.pptLiveHostContract;

    // 0. Pure normalization checks for host sourceEvent payloads
    assert.equal(normalizeBackendEvent({ sourceEvent: 'dialog-turn-completed', sessionId, turnId: 't1' }).kind, 'completed');
    assert.equal(normalizeBackendEvent({ sourceEvent: 'dialog-turn-completed', sessionId, turnId: 't1', success: false }).kind, 'failed');
    assert.equal(normalizeBackendEvent({ sourceEvent: 'dialog-turn-failed', sessionId, turnId: 't1', error: 'boom' }).kind, 'failed');
    assert.equal(normalizeBackendEvent({ sourceEvent: 'dialog-turn-cancelled', sessionId, turnId: 't1' }).kind, 'cancelled');
    const toolEv = normalizeBackendEvent({ sourceEvent: 'tool-event', sessionId, turnId: 't1', toolEvent: { type: 'Started', tool_name: 'Write' } });
    assert.equal(toolEv.kind, 'tool');
    assert.equal(toolEv.toolName, 'Write');
    assert.equal(toolEv.isFileWriteTool, true);

    // 1. Early dialog-turn-completed arriving BEFORE call() resolves must settle immediately
    runBehavior = 'early-complete-with-outline';
    await runCoworkDeckGeneration('生成产品规划大纲', { mode: 'outline_only' });
    let state = useDeckStore.getState();
    assert.equal(state.busy, false, 'busy must clear after early dialog-turn-completed');
    assert.equal(state.generation.active, false);
    assert.equal(state.generation.current, 'done');
    assert.equal(state.viewMode, 'outline');
    assert.equal(state.deck.outline.length, 1);
    assert.equal(state.deck.title, '协议回归测试稿');

    // 2. 0-file output (e.g. model returns plain text XML without tool calls) must warn loudly
    //    and NOT call readFile when readdir sees an empty workspace (0 os error 2 noise).
    files.clear();
    readFileCalls = 0;
    readdirCalls = 0;
    runBehavior = 'zero-output';
    useDeckStore.getState().replaceDeck({
      ...useDeckStore.getState().deck,
      title: '空目录测试',
      outline: [],
      slides: [],
      slide_order: [],
      status: 'planning',
    });
    await runCoworkDeckGeneration('空产出测试', { mode: 'outline_only' });
    state = useDeckStore.getState();
    assert.equal(state.busy, false, 'busy must clear on 0-output turn');
    assert.equal(state.generation.active, false);
    assert.equal(state.generation.current, 'error', '0-output turn must not pretend done');
    assert.match(state.statusMessage, /未生成大纲或幻灯片文件|Tool Calling/);
    assert.equal(readFileCalls, 0, 'readdir empty workspace must skip readFile to avoid os error 2 spam');
    assert.ok(readdirCalls >= 1, 'should check workspace directory via readdir');

    // 3. dialog-turn-failed must surface error and stop busy (after retry budget)
    runBehavior = 'failed';
    await runCoworkDeckGeneration('失败测试', { mode: 'outline_only' });
    state = useDeckStore.getState();
    assert.equal(state.busy, false);
    assert.equal(state.generation.current, 'error');
    assert.match(state.statusMessage, /Model endpoint unavailable/);

    // 4. dialog-turn-cancelled must exit cleanly without pretending outline ready
    runBehavior = 'cancelled';
    await runCoworkDeckGeneration('取消测试', { mode: 'outline_only' });
    state = useDeckStore.getState();
    assert.equal(state.busy, false);
    assert.notEqual(state.generation.current, 'done');
  } finally {
    restore();
  }
});
