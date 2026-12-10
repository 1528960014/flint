import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

// Serialized into the *main world* before application scripts on each new document.
// Count executed callbacks, not registrations: cancelled RAFs must not count. The
// optional interaction frame clock uses the original functions, not our wrapper.
function instrumentDocument() {
  if (top !== window || location.protocol !== 'flint:') return;
  const request = window.requestAnimationFrame;
  const cancel = window.cancelAnimationFrame.bind(window);
  let active = null, observer, probeId;
  window.requestAnimationFrame = function (callback) {
    if (typeof callback !== 'function') return request.call(this, callback);
    return request.call(this, function (ts) {
      if (active) {
        active.appRafCallbacks++;
        if (active.appFrameTimes.at(-1) !== ts) active.appFrameTimes.push(ts);
      }
      return callback.call(this, ts);
    });
  };
  function frame(ts) {
    active.probeFrameTimes.push(ts);
    probeId = request.call(window, frame);
  }
  function record(entries) {
    for (const { startTime, duration } of entries) {
      if (startTime >= active.startMs && duration > 50) active.longTasks.push({ startTime, duration });
    }
  }
  function note(reason) {
    if (active) active.foregroundEvents.push({ reason, atMs: performance.now(), focused: document.hasFocus(), hidden: document.hidden });
  }
  window.addEventListener('blur', () => note('blur'));
  document.addEventListener('visibilitychange', () => { if (document.hidden) note('hidden'); });
  function foreground() { return !document.hidden && document.hasFocus(); }
  Object.defineProperty(window, '__flintPerf', { value: {
    installedWhileLoading: document.readyState === 'loading',
    begin(probe) {
      if (active || !foreground() || !PerformanceObserver.supportedEntryTypes.includes('longtask'))
        throw new Error('Cannot measure: inactive document, overlapping window or no longtask support');
      active = { startMs: performance.now(), appRafCallbacks: 0, appFrameTimes: [], probeFrameTimes: [], longTasks: [], foregroundEvents: [] };
      window.__flintPerfPush.begin();
      observer = new PerformanceObserver(list => record(list.getEntries()));
      observer.observe({ type: 'longtask' });
      // Establish the first frame before dispatching input so entry/typing stalls
      // before the second callback are represented in the interval distribution.
      if (probe) return new Promise(resolve => { probeId = request.call(window, ts => { frame(ts); resolve(); }); });
    },
    end() {
      const endMs = performance.now();
      if (probeId !== undefined) cancel(probeId);
      probeId = undefined;
      record(observer.takeRecords());
      observer.disconnect();
      const pushes = window.__flintPerfPush.end();
      const result = { ...active, pushes, endMs, foreground: foreground() };
      active = null;
      return result;
    },
  } });
}

export async function connectPage(wc) {
  const dbg = wc.debugger;
  dbg.attach('1.3'); // In-process CDP; no remote debugging port / user browser.
  const send = (method, params) => dbg.sendCommand(method, params);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Performance.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + instrumentDocument + ')()' });
  const evaluate = async (fn, arg = null) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: '(' + fn + ')(' + JSON.stringify(arg) + ')', awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const wait = async (label, fn) => {
    const end = performance.now() + 15_000;
    do {
      const result = await fn();
      if (result) return result;
      await sleep(80);
    } while (performance.now() < end);
    const detail = await evaluate(() => ({ title: document.title, visible: document.visibilityState,
      body: document.body?.innerText.slice(-1200), scenes: [...document.querySelectorAll('[data-testid]')]
        .filter(e => e.checkVisibility() && e.getClientRects().length).map(e => e.dataset.testid).slice(0,100) }));
    throw new Error('Waiting for ' + label + ': ' + JSON.stringify(detail));
  };
  const element = (selector, action) => evaluate(([sel, act]) => {
    const el = [...document.querySelectorAll(sel)].find(e => e.checkVisibility() && e.getClientRects().length);
    if (!el || el.disabled) return false;
    if (act === 'click') el.click();
    if (act === 'focus') { el.focus(); return document.activeElement === el; }
    return true;
  }, [selector, action]);
  return { send, evaluate, wait, element,
    shown: selector => wait(selector, () => element(selector)),
    click: selector => wait('click ' + selector, () => element(selector, 'click')),
    focus: selector => wait('focus ' + selector, () => element(selector, 'focus')),
    rpc: (cmd, request = {}) => evaluate(([cmd, request]) => window.__FLINT_DESKTOP_HOST__.transport.invoke(cmd, { request }), [cmd, request]),
    verifyProbe: async () => assert.equal(await evaluate(() => window.__flintPerf?.installedWhileLoading), true,
      'Missing early renderer probe'),
  };
}
