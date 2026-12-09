import {
  subscribeEngineeringTerminalEvents,
  useEngineeringSceneStore,
  type NormalizedTerminalEvent,
} from '@/domains/stores/engineeringSceneStore';
import { buildFlintXtermTheme, loadXtermModules } from './adapters/xtermLazy';
import type {
  TerminalRendererMode,
  XtermDisposable,
  XtermFitAddonLike,
  XtermTerminalLike,
  XtermWebglAddonLike,
} from './types';

interface ManagedTerminalRecord {
  terminalId: string;
  hostEl: HTMLDivElement;
  terminal: XtermTerminalLike;
  fitAddon: XtermFitAddonLike;
  webglAddon: XtermWebglAddonLike | null;
  webglContextLossSub: XtermDisposable | null;
  dataSub: XtermDisposable;
  resizeSub: XtermDisposable;
  resizeObserver: ResizeObserver | null;
  themeObserver: MutationObserver | null;
  rendererMode: TerminalRendererMode;
  opened: boolean;
  historyLoaded: boolean;
  pendingChunks: string[];
  disposed: boolean;
  onRendererChange?: (mode: TerminalRendererMode) => void;
}

export interface AttachTerminalCallbacks {
  onRendererMode?: (mode: TerminalRendererMode) => void;
}

/**
 * Independent xterm.js lifecycle manager keyed by `terminalId`.
 * Keeps buffers alive across tab switches via host element re-parenting,
 * degrades WebGL -> DOM cleanly on failure/context loss, and releases all GPU,
 * observer, and daemon stream resources when a terminal is explicitly closed.
 */
export class TerminalInstanceManager {
  private readonly records = new Map<string, ManagedTerminalRecord>();
  private readonly creating = new Map<string, Promise<ManagedTerminalRecord>>();
  private unsubscribeDaemonEvents: (() => void) | null = null;

  has(terminalId: string): boolean {
    return this.records.has(terminalId);
  }

  getActiveCount(): number {
    return this.records.size;
  }

  hasDaemonSubscription(): boolean {
    return this.unsubscribeDaemonEvents !== null;
  }

  getRendererMode(terminalId: string): TerminalRendererMode | null {
    return this.records.get(terminalId)?.rendererMode ?? null;
  }

  async attach(
    terminalId: string,
    viewportEl: HTMLElement,
    callbacks: AttachTerminalCallbacks = {},
  ): Promise<TerminalRendererMode> {
    const record = await this.ensureInstance(terminalId);
    if (record.disposed) return 'dom';

    record.onRendererChange = callbacks.onRendererMode;

    // Re-parent the persistent hostEl into the current viewport without destroying xterm buffer.
    if (record.hostEl.parentElement !== viewportEl) {
      viewportEl.replaceChildren(record.hostEl);
    }

    if (!record.opened) {
      record.terminal.open(record.hostEl);
      record.opened = true;
      this.tryEnableWebgl(record);

      // Flush any buffered chunks that arrived before open().
      while (record.pendingChunks.length > 0) {
        const chunk = record.pendingChunks.shift();
        if (chunk) record.terminal.write(chunk);
      }

      if (!record.historyLoaded) {
        record.historyLoaded = true;
        void useEngineeringSceneStore
          .getState()
          .getTerminalHistory(terminalId)
          .then(history => {
            if (!record.disposed && history) {
              record.terminal.write(history);
            }
          })
          .catch(() => {});
      }
    }

    this.attachObservers(record, viewportEl);
    this.safeFit(record);
    record.terminal.focus();
    callbacks.onRendererMode?.(record.rendererMode);
    return record.rendererMode;
  }

  /**
   * Detaches viewport observers on tab switch or scene unmount while preserving
   * the xterm instance and its full scrollback buffer in memory.
   */
  detach(terminalId: string): void {
    const record = this.records.get(terminalId);
    if (!record || record.disposed) return;
    record.resizeObserver?.disconnect();
    record.resizeObserver = null;
    record.onRendererChange = undefined;
    if (record.hostEl.parentElement) {
      record.hostEl.parentElement.removeChild(record.hostEl);
    }
  }

  clear(terminalId: string): void {
    const record = this.records.get(terminalId);
    if (record && !record.disposed) {
      record.terminal.clear();
    }
  }

  focus(terminalId: string): void {
    const record = this.records.get(terminalId);
    if (record && !record.disposed) {
      record.terminal.focus();
    }
  }

  /**
   * Explicitly closes and releases all resources for `terminalId`:
   * WebGL context, FitAddon, ResizeObserver, MutationObserver, xterm instance,
   * and unsubscribes from daemon events once no terminals remain.
   */
  dispose(terminalId: string): void {
    const record = this.records.get(terminalId);
    if (!record) return;
    record.disposed = true;
    this.records.delete(terminalId);

    record.resizeObserver?.disconnect();
    record.resizeObserver = null;
    record.themeObserver?.disconnect();
    record.themeObserver = null;
    record.webglContextLossSub?.dispose();
    record.webglContextLossSub = null;
    try {
      record.webglAddon?.dispose();
    } catch {
      // Ignore double-dispose from lost WebGL contexts
    }
    record.webglAddon = null;
    record.dataSub.dispose();
    record.resizeSub.dispose();
    try {
      record.fitAddon.dispose();
    } catch {
      // Ignore addon dispose errors
    }
    try {
      record.terminal.dispose();
    } catch {
      // Ignore terminal dispose errors
    }
    record.hostEl.remove();

    if (this.records.size === 0 && this.unsubscribeDaemonEvents) {
      this.unsubscribeDaemonEvents();
      this.unsubscribeDaemonEvents = null;
    }
  }

  disposeAll(): void {
    for (const id of [...this.records.keys()]) {
      this.dispose(id);
    }
    if (this.unsubscribeDaemonEvents) {
      this.unsubscribeDaemonEvents();
      this.unsubscribeDaemonEvents = null;
    }
  }

  private ensureDaemonSubscription(): void {
    if (this.unsubscribeDaemonEvents) return;
    this.unsubscribeDaemonEvents = subscribeEngineeringTerminalEvents(event => {
      this.handleDaemonEvent(event);
    });
  }

  private handleDaemonEvent(event: NormalizedTerminalEvent): void {
    const record = this.records.get(event.terminalId);
    if (!record || record.disposed) return;

    if (event.type === 'data') {
      if (record.opened) {
        record.terminal.write(event.data);
      } else {
        record.pendingChunks.push(event.data);
      }
      return;
    }

    if (event.type === 'exit') {
      const suffix = event.exitCode !== null ? ` (exit ${event.exitCode})` : '';
      const notice = `\r\n\x1b[90m[进程已退出${suffix}]\x1b[0m\r\n`;
      if (record.opened) record.terminal.write(notice);
      else record.pendingChunks.push(notice);
    }
  }

  private ensureInstance(terminalId: string): Promise<ManagedTerminalRecord> {
    const existing = this.records.get(terminalId);
    if (existing && !existing.disposed) return Promise.resolve(existing);

    const inflight = this.creating.get(terminalId);
    if (inflight) return inflight;

    this.ensureDaemonSubscription();

    const promise = loadXtermModules().then(mods => {
      const hostEl = document.createElement('div');
      hostEl.className = 'h-full w-full';
      hostEl.dataset.xtermHost = terminalId;

      const terminal = new mods.Terminal({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: 'var(--flint-font-mono), ui-monospace, SFMono-Regular, Menlo, monospace',
        scrollback: 5000,
        convertEol: false,
        theme: buildFlintXtermTheme(),
      });

      const fitAddon = new mods.FitAddon();
      terminal.loadAddon(fitAddon);

      const dataSub = terminal.onData(data => {
        void useEngineeringSceneStore.getState().writeTerminal(terminalId, data).catch(() => {});
      });

      const resizeSub = terminal.onResize(({ cols, rows }) => {
        if (cols > 0 && rows > 0) {
          void useEngineeringSceneStore.getState().resizeTerminal(terminalId, cols, rows).catch(() => {});
        }
      });

      let themeObserver: MutationObserver | null = null;
      if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
        themeObserver = new MutationObserver(() => {
          terminal.options.theme = buildFlintXtermTheme();
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['style', 'class', 'data-theme'],
        });
      }

      const record: ManagedTerminalRecord = {
        terminalId,
        hostEl,
        terminal,
        fitAddon,
        webglAddon: null,
        webglContextLossSub: null,
        dataSub,
        resizeSub,
        resizeObserver: null,
        themeObserver,
        rendererMode: 'dom',
        opened: false,
        historyLoaded: false,
        pendingChunks: [],
        disposed: false,
      };
      this.records.set(terminalId, record);
      return record;
    });

    this.creating.set(terminalId, promise);
    return promise.finally(() => {
      if (this.creating.get(terminalId) === promise) {
        this.creating.delete(terminalId);
      }
    });
  }

  private tryEnableWebgl(record: ManagedTerminalRecord): void {
    void loadXtermModules().then(mods => {
      if (record.disposed || !mods.WebglAddon) return;
      try {
        const addon = new mods.WebglAddon();
        record.webglContextLossSub = addon.onContextLoss(() => {
          try {
            addon.dispose();
          } catch {
            // Ignore
          }
          record.webglAddon = null;
          record.webglContextLossSub?.dispose();
          record.webglContextLossSub = null;
          record.rendererMode = 'dom';
          record.onRendererChange?.('dom');
        });
        record.terminal.loadAddon(addon);
        record.webglAddon = addon;
        record.rendererMode = 'webgl';
        record.onRendererChange?.('webgl');
      } catch {
        // Graceful fallback to standard DOM/Canvas renderer when WebGL is unavailable.
        record.webglAddon = null;
        record.rendererMode = 'dom';
        record.onRendererChange?.('dom');
      }
    });
  }

  private attachObservers(record: ManagedTerminalRecord, viewportEl: HTMLElement): void {
    record.resizeObserver?.disconnect();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => this.safeFit(record));
      observer.observe(viewportEl);
      record.resizeObserver = observer;
    }
  }

  private safeFit(record: ManagedTerminalRecord): void {
    if (record.disposed || !record.opened) return;
    try {
      record.fitAddon.fit();
    } catch {
      // Ignore fit errors when viewport has 0x0 dimensions (hidden tab / jsdom).
    }
  }
}

export const terminalInstanceManager = new TerminalInstanceManager();
