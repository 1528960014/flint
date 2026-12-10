/* global window, document, PerformanceObserver, MutationObserver, requestAnimationFrame, cancelAnimationFrame, setTimeout */
// Serialized by Playwright. Browser timestamps (ms since this document's time origin) only.
export function installSampler() {
  window.__polish = { arm };
  async function arm() {
    const observers = [], entries = [], supported = {}, ticks = [], inputs = [];
    let dropped = 0, raf, start = null;
    function collect(records) {
      for (const e of records) {
        const { entryType: type, name, startTime: t, duration } = e;
        if (type === 'event' || type === 'first-input') {
          entries.push({ type, name, t, duration, interactionId: e.interactionId,
            processingStart: e.processingStart, processingEnd: e.processingEnd });
        } else if (type === 'layout-shift') {
          entries.push({ type, t, value: e.value, hadRecentInput: e.hadRecentInput });
        } else entries.push({ type, t, duration });
      }
    }
    for (const type of ['event', 'first-input', 'layout-shift', 'longtask']) {
      supported[type] = false;
      if (!window.PerformanceObserver?.supportedEntryTypes.includes(type)) continue;
      const observer = new PerformanceObserver((list, _, options) => {
        dropped += options?.droppedEntriesCount ?? 0;
        collect(list.getEntries());
      });
      observer.observe(type === 'event' ? { type, durationThreshold: 16 } : { type });
      observers.push(observer);
      supported[type] = true;
    }
    function input(e) {
      if (!e.isTrusted) return;
      start ??= e.timeStamp;
      inputs.push({ t: e.timeStamp, type: e.type });
    }
    function frame(t) { ticks.push(t); raf = requestAnimationFrame(frame); }
    // Obtain an actual preceding frame; don't lose an input that blocks its first paint.
    await new Promise(resolve => requestAnimationFrame(t => { frame(t); resolve(); }));
    window.addEventListener('pointerdown', input, true);
    window.addEventListener('keydown', input, true);
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    window.__polish.finish = async () => {
      // The driver has verified the destination. Include running finite CSS/WAAPI
      // transitions, never loop an idle sampler waiting for screenshots or encoders.
      await nextFrame();
      const active = document.getAnimations().filter(a => a.playState === 'running'
        && Number.isFinite(a.effect?.getComputedTiming().endTime));
      await Promise.all(active.map(a => a.finished.catch(() => {})));
      // Layout projection and MotionValue springs can write inline transforms
      // via JS, so getAnimations() alone may miss the entire visible tail.
      let changed = false, quiet = 0, end;
      const observer = new MutationObserver(() => { changed = true; });
      observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['style'], childList: true });
      const deadline = window.performance.now() + 2000;
      try {
        do {
          end = await nextFrame();
          quiet = changed || observer.takeRecords().length ? 0 : quiet + 1;
          changed = false;
        } while (quiet < 2 && end < deadline);
      } finally { observer.disconnect(); }
      const unsettled = quiet < 2;
      cancelAnimationFrame(raf);
      window.removeEventListener('pointerdown', input, true);
      window.removeEventListener('keydown', input, true);
      // Event Timing/Long Task delivery is asynchronous. Freeze the window FIRST.
      await new Promise(resolve => setTimeout(resolve, 200));
      for (const o of observers) { collect(o.takeRecords()); o.disconnect(); }
      const intervals = [];
      for (let i = 1; start !== null && i < ticks.length; i++) {
        if (ticks[i] > start && ticks[i - 1] < end) intervals.push(ticks[i] - ticks[i - 1]);
      }
      return { start, end, inputs, supported, dropped, unsettled, intervals, entries: entries.filter(e =>
        start !== null && e.t < end && (e.type === 'longtask' ? e.t + e.duration > start : e.t >= start)) };
    };
  }
}
