/**
 * Low-overhead, persistent UI freeze / click-dead / memory-spike diagnostics.
 *
 * Exposes `globalThis.__flintDiagnostics` so any layer (including decoupled
 * modules such as FlowChat / session navigation) can record structured events
 * via `globalThis.__flintDiagnostics?.record?.(category, event, data)` without
 * creating import cycles.
 *
 * Automatically captures:
 *  a) Scene transition traces (fromScene -> toScene, heap MB before/after,
 *     DOM node count, and suspicious invisible/inert/pointer-blocking overlays).
 *  b) Main-thread stalls via PerformanceObserver(`longtask`, >100ms) and a
 *     rAF heartbeat watchdog (frame delta >250ms).
 *  c) Click-dead probe (capture-phase pointerdown/click inspection for inert
 *     ancestors, opacity:0 covers, inactive scene containers, pointer-events:none
 *     anomalies, or post-click rAF stalls >250ms).
 *  d) Memory spike alarms (5s periodic + transition sampling; warns when heap
 *     jumps >80MB in one step or exceeds 700MB).
 *
 * Retains the latest 300 entries in a ring buffer and flushes batches every
 * 500ms to the Electron preload IPC bridge (`window.flintDiagnostics.appendEvents`
 * or `window.__FLINT_DESKTOP_HOST__.diagnostics.appendEvents`). Completely safe
 * (no-op persistence) in non-Electron / test environments.
 */

export interface UiDiagEntry {
  ts: number;
  iso: string;
  source: 'renderer';
  category: string;
  event: string;
  scene?: string | null;
  heapUsedMb?: number;
  domNodes?: number;
  data?: Record<string, unknown>;
}

export interface FlintDiagnosticsApi {
  record(category: string, event: string, data?: Record<string, unknown>): void;
  getRecent(): UiDiagEntry[];
  flush(): void;
}

export interface FlintPreloadDiagnosticsBridge {
  appendEvents(events: UiDiagEntry[]): void | Promise<void>;
}

declare global {
  // eslint-disable-next-line no-var
  var __flintDiagnostics: FlintDiagnosticsApi | undefined;

  interface Window {
    flintDiagnostics?: FlintPreloadDiagnosticsBridge;
  }
}

export interface UiFreezeDiagnosticsOptions {
  /** Returns the current active scene/tab id for enriching events. */
  getCurrentScene?: () => string | null;
  /** Subscribe to scene changes; returns unsubscribe callback. */
  subscribeSceneChange?: (listener: (nextScene: string | null, prevScene: string | null) => void) => () => void;
  /** Override sink used when flushing batches (defaults to Electron preload bridge). */
  sink?: (events: UiDiagEntry[]) => void;
  /** Ring buffer size (default 300). */
  maxEntries?: number;
  /** Flush throttle interval in ms (default 500). */
  flushIntervalMs?: number;
  /** Long task threshold in ms (default 100). */
  longTaskThresholdMs?: number;
  /** rAF stall threshold in ms (default 250). */
  rafStallThresholdMs?: number;
  /** Memory periodic sampling interval in ms (default 5000). */
  memoryPollIntervalMs?: number;
  /** Single-step memory jump warning threshold in MB (default 80). */
  memorySpikeDeltaMb?: number;
  /** Absolute heap warning threshold in MB (default 700). */
  memoryHighWaterMb?: number;
  /** Disable rAF/PerformanceObserver/intervals (useful in deterministic unit tests). */
  disableBackgroundLoops?: boolean;
}

export interface UiFreezeDiagnosticsController {
  api: FlintDiagnosticsApi;
  inspectSceneTransition(fromScene: string | null, toScene: string | null): void;
  inspectClickTarget(target: EventTarget | null, eventType: 'pointerdown' | 'click'): void;
  sampleMemory(trigger: string): void;
  dispose(): void;
}

const DEFAULT_MAX_ENTRIES = 300;
const DEFAULT_FLUSH_INTERVAL_MS = 500;
const DEFAULT_LONG_TASK_THRESHOLD_MS = 100;
const DEFAULT_RAF_STALL_THRESHOLD_MS = 250;
const DEFAULT_MEMORY_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MEMORY_SPIKE_DELTA_MB = 80;
const DEFAULT_MEMORY_HIGH_WATER_MB = 700;
const BYTES_PER_MB = 1024 * 1024;
const MAX_OVERLAY_WARNINGS_PER_SCAN = 5;
const LARGE_OVERLAY_VIEWPORT_RATIO = 0.4;

function roundMb(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MB) * 100) / 100;
}

export function readJsHeapUsedMb(): number | undefined {
  if (typeof performance === 'undefined' || !('memory' in performance)) {
    return undefined;
  }
  const raw: unknown = Reflect.get(performance, 'memory');
  if (!raw || typeof raw !== 'object' || !('usedJSHeapSize' in raw)) {
    return undefined;
  }
  const used: unknown = Reflect.get(raw, 'usedJSHeapSize');
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) {
    return undefined;
  }
  return roundMb(used);
}

function readDomNodeCount(): number | undefined {
  if (typeof document === 'undefined' || !document.documentElement) {
    return undefined;
  }
  try {
    return document.getElementsByTagName('*').length;
  } catch {
    return undefined;
  }
}

function defaultPreloadSink(events: UiDiagEntry[]): void {
  if (events.length === 0 || typeof window === 'undefined') return;
  try {
    const direct = window.flintDiagnostics;
    if (direct && typeof direct.appendEvents === 'function') {
      void direct.appendEvents(events);
      return;
    }
    const host: unknown = Reflect.get(window, '__FLINT_DESKTOP_HOST__');
    if (host && typeof host === 'object' && 'diagnostics' in host) {
      const diag: unknown = Reflect.get(host, 'diagnostics');
      if (diag && typeof diag === 'object' && 'appendEvents' in diag) {
        const appendFn: unknown = Reflect.get(diag, 'appendEvents');
        if (typeof appendFn === 'function') {
          void (appendFn as (batch: UiDiagEntry[]) => unknown)(events);
        }
      }
    }
  } catch {
    // Diagnostics persistence must never throw into app code.
  }
}

interface DomElementSummary {
  tag: string;
  id?: string;
  className?: string;
  testId?: string;
  part?: string;
  sceneId?: string;
  rect?: { x: number; y: number; w: number; h: number };
  zIndex?: string;
  opacity?: string;
  pointerEvents?: string;
  visibility?: string;
  inert?: boolean;
  appRegion?: string;
}

function summarizeElement(el: Element): DomElementSummary {
  const summary: DomElementSummary = {
    tag: el.tagName.toLowerCase(),
  };
  if (el.id) summary.id = el.id;
  if (typeof el.className === 'string' && el.className.trim()) {
    summary.className = el.className.trim().slice(0, 120);
  }
  const testId = el.getAttribute('data-testid');
  if (testId) summary.testId = testId;
  const part = el.getAttribute('data-openbitfun-part');
  if (part) summary.part = part;
  const sceneId = el.getAttribute('data-scene-id') ?? el.getAttribute('data-openbitfun-scene-id');
  if (sceneId) summary.sceneId = sceneId;
  if (el.hasAttribute('inert')) summary.inert = true;

  if (typeof el.getBoundingClientRect === 'function') {
    try {
      const r = el.getBoundingClientRect();
      summary.rect = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    } catch {
      // Ignore rect failures on detached nodes.
    }
  }

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const cs = window.getComputedStyle(el);
      if (cs.zIndex && cs.zIndex !== 'auto') summary.zIndex = cs.zIndex;
      if (cs.opacity && cs.opacity !== '1') summary.opacity = cs.opacity;
      if (cs.pointerEvents && cs.pointerEvents !== 'auto') summary.pointerEvents = cs.pointerEvents;
      if (cs.visibility && cs.visibility !== 'visible') summary.visibility = cs.visibility;
      const appRegion = cs.getPropertyValue('-webkit-app-region').trim();
      if (appRegion && appRegion !== 'no-drag' && appRegion !== 'none') {
        summary.appRegion = appRegion;
      }
    } catch {
      // Ignore computed-style errors.
    }
  }

  return summary;
}

function buildAncestorPath(el: Element, maxDepth = 6): DomElementSummary[] {
  const path: DomElementSummary[] = [];
  let cur: Element | null = el;
  while (cur && path.length < maxDepth) {
    path.push(summarizeElement(cur));
    cur = cur.parentElement;
  }
  return path;
}

/**
 * Scans known overlay/scene/backdrop containers for invisible or inactive
 * full-screen / large covers that still intercept pointer events.
 */
export function scanSuspiciousOverlays(): DomElementSummary[] {
  if (typeof document === 'undefined' || typeof window === 'undefined') return [];
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  const minArea = vw > 0 && vh > 0 ? vw * vh * LARGE_OVERLAY_VIEWPORT_RATIO : 0;

  const candidates = document.querySelectorAll(
    [
      '[data-openbitfun-overlay-layer]',
      '.openbitfun-settings-modal',
      '[data-openbitfun-part="sceneArea"][inert]',
      '[data-openbitfun-part="navArea"][inert]:not(.is-collapsed)',
      '[data-testid="scene-viewport-scene"][data-scene-active="false"]',
      '[role="dialog"]',
      '[data-openbitfun-part="backdrop"]',
    ].join(', '),
  );

  const warnings: DomElementSummary[] = [];
  for (const el of candidates) {
    if (warnings.length >= MAX_OVERLAY_WARNINGS_PER_SCAN) break;
    try {
      const cs = window.getComputedStyle(el);
      const isSceneOrNavStuckInert =
        (el.getAttribute('data-openbitfun-part') === 'sceneArea' ||
          el.getAttribute('data-openbitfun-part') === 'navArea') &&
        el.hasAttribute('inert') &&
        !document.querySelector('[data-openbitfun-overlay-modal="true"]');

      const isHiddenInteractiveCover =
        cs.pointerEvents !== 'none' &&
        cs.display !== 'none' &&
        (Number.parseFloat(cs.opacity) === 0 ||
          el.getAttribute('data-scene-active') === 'false' ||
          el.getAttribute('data-openbitfun-overlay-state') === 'exiting');

      if (!isSceneOrNavStuckInert && !isHiddenInteractiveCover) continue;

      if (isHiddenInteractiveCover && minArea > 0) {
        const rect = el.getBoundingClientRect();
        if (rect.width * rect.height < minArea) continue;
      }

      warnings.push(summarizeElement(el));
    } catch {
      // Ignore individual element inspection errors.
    }
  }
  return warnings;
}

export function createUiFreezeDiagnostics(
  options: UiFreezeDiagnosticsOptions = {},
): UiFreezeDiagnosticsController {
  const maxEntries = Math.max(10, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const flushIntervalMs = Math.max(50, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
  const longTaskThresholdMs = options.longTaskThresholdMs ?? DEFAULT_LONG_TASK_THRESHOLD_MS;
  const rafStallThresholdMs = options.rafStallThresholdMs ?? DEFAULT_RAF_STALL_THRESHOLD_MS;
  const memoryPollIntervalMs = options.memoryPollIntervalMs ?? DEFAULT_MEMORY_POLL_INTERVAL_MS;
  const memorySpikeDeltaMb = options.memorySpikeDeltaMb ?? DEFAULT_MEMORY_SPIKE_DELTA_MB;
  const memoryHighWaterMb = options.memoryHighWaterMb ?? DEFAULT_MEMORY_HIGH_WATER_MB;
  const sink = options.sink ?? defaultPreloadSink;

  const ring: UiDiagEntry[] = [];
  const pendingFlush: UiDiagEntry[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let lastHeapMb: number | undefined = readJsHeapUsedMb();
  let lastHighWaterAlertTs = 0;

  const currentScene = (): string | null => {
    try {
      return options.getCurrentScene ? options.getCurrentScene() : null;
    } catch {
      return null;
    }
  };

  const flush = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingFlush.length === 0) return;
    const batch = pendingFlush.splice(0, pendingFlush.length);
    try {
      sink(batch);
    } catch {
      // Never propagate sink errors.
    }
  };

  const scheduleFlush = (): void => {
    if (disposed || flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, flushIntervalMs);
  };

  const record = (
    category: string,
    event: string,
    data?: Record<string, unknown>,
  ): void => {
    const now = Date.now();
    const heapUsedMb = readJsHeapUsedMb();
    const entry: UiDiagEntry = {
      ts: now,
      iso: new Date(now).toISOString(),
      source: 'renderer',
      category: String(category),
      event: String(event),
      scene: currentScene(),
      ...(heapUsedMb !== undefined ? { heapUsedMb } : {}),
      ...(data && Object.keys(data).length > 0 ? { data } : {}),
    };

    ring.push(entry);
    if (ring.length > maxEntries) {
      ring.splice(0, ring.length - maxEntries);
    }
    pendingFlush.push(entry);
    if (pendingFlush.length > maxEntries) {
      pendingFlush.splice(0, pendingFlush.length - maxEntries);
    }
    scheduleFlush();
  };

  const sampleMemory = (trigger: string): void => {
    const heapMb = readJsHeapUsedMb();
    if (heapMb === undefined) return;
    const prev = lastHeapMb;
    const deltaMb = prev !== undefined ? Math.round((heapMb - prev) * 100) / 100 : 0;
    lastHeapMb = heapMb;

    const now = Date.now();
    const jumped = prev !== undefined && deltaMb >= memorySpikeDeltaMb;
    const highWater = heapMb >= memoryHighWaterMb && now - lastHighWaterAlertTs >= 15_000;
    if (jumped || highWater) {
      if (highWater) lastHighWaterAlertTs = now;
      record('memory', jumped ? 'heap_spike' : 'heap_high_water', {
        trigger,
        heapUsedMb: heapMb,
        prevHeapUsedMb: prev,
        deltaMb,
        domNodes: readDomNodeCount(),
      });
    }
  };

  const inspectSceneTransition = (
    fromScene: string | null,
    toScene: string | null,
  ): void => {
    const heapBeforeMb = lastHeapMb;
    const heapAfterMb = readJsHeapUsedMb();
    const domNodes = readDomNodeCount();
    const suspiciousOverlays = scanSuspiciousOverlays();

    record('scene', 'transition', {
      fromScene,
      toScene,
      heapBeforeMb,
      heapAfterMb,
      domNodes,
      ...(suspiciousOverlays.length > 0 ? { suspiciousOverlays } : {}),
    });

    if (suspiciousOverlays.length > 0) {
      record('overlay', 'suspicious_cover_detected', {
        fromScene,
        toScene,
        count: suspiciousOverlays.length,
        covers: suspiciousOverlays,
      });
    }

    sampleMemory(`scene:${fromScene ?? 'none'}->${toScene ?? 'none'}`);
  };

  const inspectClickTarget = (
    target: EventTarget | null,
    eventType: 'pointerdown' | 'click',
  ): void => {
    if (typeof Element === 'undefined' || !(target instanceof Element)) return;

    const anomalies: string[] = [];
    let cur: Element | null = target;
    let depth = 0;
    while (cur && depth < 12) {
      if (cur.hasAttribute('inert')) {
        anomalies.push('inert_ancestor');
      }
      if (cur.getAttribute('data-scene-active') === 'false') {
        anomalies.push('inactive_scene_container');
      }
      if (cur.getAttribute('data-openbitfun-overlay-state') === 'exiting') {
        anomalies.push('exiting_overlay_layer');
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const cs = window.getComputedStyle(cur);
          if (Number.parseFloat(cs.opacity) === 0 && cs.pointerEvents !== 'none') {
            anomalies.push('opacity_zero_cover');
          }
          if (cur === target && cs.pointerEvents === 'none') {
            anomalies.push('target_pointer_events_none');
          }
          const appRegion = cs.getPropertyValue('-webkit-app-region').trim();
          if (cur === target && appRegion === 'drag') {
            anomalies.push('target_app_region_drag');
          }
        } catch {
          // Ignore computed-style errors.
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }

    const uniqueAnomalies = anomalies.length > 0 ? Array.from(new Set(anomalies)) : [];
    if (uniqueAnomalies.length > 0) {
      record('click_dead', `${eventType}_anomaly`, {
        anomalies: uniqueAnomalies,
        target: summarizeElement(target),
        path: buildAncestorPath(target, 6),
        domNodes: readDomNodeCount(),
      });
    }

    // Check whether the next animation frame after the click stalls >250ms.
    if (
      !options.disableBackgroundLoops &&
      eventType === 'click' &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      const clickStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const targetSummary = summarizeElement(target);
      window.requestAnimationFrame(() => {
        if (disposed) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const stallMs = Math.round(now - clickStart);
        if (stallMs > rafStallThresholdMs) {
          record('click_dead', 'post_click_raf_stall', {
            stallMs,
            target: targetSummary,
            domNodes: readDomNodeCount(),
          });
        }
      });
    }
  };

  // Capture-phase pointerdown / click listeners.
  const onPointerDown = (event: Event) => {
    inspectClickTarget(event.target, 'pointerdown');
  };
  const onClick = (event: Event) => {
    inspectClickTarget(event.target, 'click');
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('click', onClick, true);
  }

  // Scene subscription.
  const unsubscribeScene = options.subscribeSceneChange?.((nextScene, prevScene) => {
    inspectSceneTransition(prevScene, nextScene);
  });

  // LongTask PerformanceObserver (>100ms).
  let longTaskObserver: PerformanceObserver | null = null;
  if (
    !options.disableBackgroundLoops &&
    typeof PerformanceObserver !== 'undefined'
  ) {
    try {
      const supported =
        typeof PerformanceObserver.supportedEntryTypes === 'object' &&
        Array.isArray(PerformanceObserver.supportedEntryTypes)
          ? PerformanceObserver.supportedEntryTypes.includes('longtask')
          : true;
      if (supported) {
        longTaskObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration >= longTaskThresholdMs) {
              record('stall', 'longtask', {
                durationMs: Math.round(entry.duration),
                name: entry.name,
                startTimeMs: Math.round(entry.startTime),
              });
            }
          }
        });
        longTaskObserver.observe({ entryTypes: ['longtask'] });
      }
    } catch {
      longTaskObserver = null;
    }
  }

  // rAF heartbeat watchdog (>250ms frame gap while document is visible).
  let rafId: number | null = null;
  let lastFrameAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const onVisibilityChange = () => {
    lastFrameAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  };

  if (
    !options.disableBackgroundLoops &&
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function'
  ) {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    const tick = (ts: number) => {
      if (disposed) return;
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const deltaMs = Math.round(ts - lastFrameAt);
      lastFrameAt = ts;
      if (!hidden && deltaMs > rafStallThresholdMs) {
        record('stall', 'raf_watchdog', {
          stallMs: deltaMs,
          domNodes: readDomNodeCount(),
        });
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
  }

  // Periodic memory spike watcher (5s).
  let memoryTimer: ReturnType<typeof setInterval> | null = null;
  if (!options.disableBackgroundLoops && typeof setInterval === 'function') {
    memoryTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      sampleMemory('poll_5s');
    }, memoryPollIntervalMs);
  }

  // Best-effort flush on pagehide / beforeunload.
  const onBeforeUnload = () => {
    flush();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', onBeforeUnload);
    window.addEventListener('beforeunload', onBeforeUnload);
  }

  const api: FlintDiagnosticsApi = {
    record,
    getRecent: () => ring.slice(),
    flush,
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    flush();
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (memoryTimer !== null) {
      clearInterval(memoryTimer);
      memoryTimer = null;
    }
    if (rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (longTaskObserver) {
      try {
        longTaskObserver.disconnect();
      } catch {
        // Ignore observer disconnect errors.
      }
      longTaskObserver = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', onBeforeUnload);
      window.removeEventListener('beforeunload', onBeforeUnload);
    }
    unsubscribeScene?.();
  };

  return {
    api,
    inspectSceneTransition,
    inspectClickTarget,
    sampleMemory,
    dispose,
  };
}

let activeController: UiFreezeDiagnosticsController | null = null;

/**
 * Installs (or replaces) the singleton renderer diagnostics collector on
 * `globalThis.__flintDiagnostics`. Returns a cleanup function suitable for
 * React `useEffect`.
 */
export function initUiFreezeDiagnostics(
  options: UiFreezeDiagnosticsOptions = {},
): () => void {
  if (activeController) {
    activeController.dispose();
    activeController = null;
  }
  const controller = createUiFreezeDiagnostics(options);
  activeController = controller;
  globalThis.__flintDiagnostics = controller.api;
  controller.api.record('diagnostics', 'initialized', {
    domNodes: readDomNodeCount(),
  });
  return () => {
    if (activeController === controller) {
      controller.dispose();
      activeController = null;
      if (globalThis.__flintDiagnostics === controller.api) {
        globalThis.__flintDiagnostics = undefined;
      }
    }
  };
}
