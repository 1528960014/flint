import { daemonEventStream } from '@/daemon-sdk';
import {
  reportTerminalError,
  subscribeEngineeringTerminalEvents,
  useEngineeringSceneStore,
  type NormalizedTerminalEvent,
} from '@/domains/stores/engineeringSceneStore';
import { ReplayWriter } from './replayWriter';
import { terminalOptions, watchEngineOptions } from '@/domains/parity-extras/enginePreferences';
import { buildFlintXtermTheme, loadXtermModules } from './adapters/xtermLazy';
import type {
  LoadedXtermModules, TerminalRendererMode, XtermDisposable, XtermFitAddonLike,
  XtermTerminalLike, XtermWebglAddonLike,
} from './types';

interface ManagedTerminalRecord {
  id: string;
  host: HTMLDivElement;
  terminal: XtermTerminalLike;
  fit?: XtermFitAddonLike;
  webgl?: XtermWebglAddonLike;
  lossSub?: XtermDisposable;
  inputSub?: XtermDisposable;
  resizeSub?: XtermDisposable;
  themeObserver?: MutationObserver;
  sizeObserver?: ResizeObserver;
  onRendererMode?: (mode: TerminalRendererMode) => void;
  lifetime: AbortController;
  offset?: number;
  writer: ReplayWriter;
  reading: boolean;
  needsRead: boolean;
  writeBuffer: string;
  writing: boolean;
  exitNotice?: string;
}

const TERMINAL_RESET = '\x1bc';

export interface AttachTerminalCallbacks {
  onRendererMode?: (mode: TerminalRendererMode) => void;
}

// A cached dynamic import resumes in a microtask of the selection click.
// Yield an actual task before constructing a cold renderer; warm terminals
// still reparent immediately. Neither branch waits for an idle/hidden RAF.
function yieldForColdOpen(viewport: HTMLElement): Promise<void> {
  const win = viewport.ownerDocument.defaultView!;
  const scheduler = (win as Window & { scheduler?: { yield?(): Promise<void> } }).scheduler;
  return scheduler?.yield?.() ?? new Promise(resolve => win.setTimeout(resolve, 0));
}

/** A detached tab retains its buffer. A pending import owns no terminal or DOM. */
export class TerminalInstanceManager {
  private readonly records = new Map<string, ManagedTerminalRecord>();
  private readonly attachments = new Map<string, { viewport: HTMLElement }>();
  private unsubscribe: (() => void) | null = null;
  private unsubLagged: (() => void) | null = null;
  private unsubState: (() => void) | null = null;
  private wasDisconnected = false;

  has(id: string): boolean { return this.records.has(id); }
  getActiveCount(): number { return this.records.size; }
  hasDaemonSubscription(): boolean { return this.unsubscribe !== null; }
  getRendererMode(id: string): TerminalRendererMode | null {
    return this.records.has(id) ? (this.records.get(id)?.webgl ? 'webgl' : 'dom') : null;
  }

  async attach(id: string, viewport: HTMLElement, callbacks: AttachTerminalCallbacks = {}): Promise<TerminalRendererMode> {
    for (const [other, owner] of this.attachments) {
      if (other !== id && owner.viewport === viewport) this.detach(other);
    }
    const owner = { viewport };
    this.attachments.set(id, owner);
    try {
      this.unsubscribe ??= subscribeEngineeringTerminalEvents(event => this.handleEvent(event));
      this.unsubLagged ??= daemonEventStream.onLagged(() => this.resyncAll());
      this.unsubState ??= daemonEventStream.onStateChange(state => {
        if (state === 'ready') {
          if (this.wasDisconnected) {
            this.wasDisconnected = false;
            this.resyncAll();
          }
        } else {
          this.wasDisconnected = true;
        }
      });
      let record = this.records.get(id);
      if (!record) {
        const mods = await loadXtermModules();
        // detach, dispose, a tab switch, or even a later attach of the same ID wins.
        if (this.attachments.get(id) !== owner) return 'dom';
        await yieldForColdOpen(viewport);
        if (this.attachments.get(id) !== owner) return 'dom';
        record = this.create(id, viewport, mods);
      } else if (record.host.parentElement !== viewport) {
        viewport.replaceChildren(record.host);
      }

      record.onRendererMode = callbacks.onRendererMode;
      record.sizeObserver?.disconnect();
      if (typeof ResizeObserver !== 'undefined') {
        // observe() delivers the initial size before paint. An eager fit
        // here also forced layout inside the input task, then measured twice.
        record.sizeObserver = new ResizeObserver(() => {
          if (this.attachments.get(id) === owner) this.fit(record);
        });
        record.sizeObserver.observe(viewport);
      } else this.fit(record);
      if (!viewport.closest('[inert], [hidden]')) record.terminal.focus();
      const mode = record.webgl ? 'webgl' : 'dom';
      callbacks.onRendererMode?.(mode);
      return mode;
    } catch (err) {
      if (this.attachments.get(id) !== owner) return 'dom';
      this.dispose(id);
      throw err;
    }
  }

  detach(id: string): void {
    this.attachments.delete(id);
    const r = this.records.get(id);
    if (r) {
      r.onRendererMode = undefined;
      r.sizeObserver?.disconnect();
      r.host.remove();
    }
    this.unsubscribeIfIdle();
  }

  clear(id: string): void { this.records.get(id)?.terminal.clear(); }
  focus(id: string): void { this.records.get(id)?.terminal.focus(); }

  dispose(id: string): void {
    this.detach(id);
    const r = this.records.get(id);
    if (!r) return;
    this.records.delete(id);
    r.writeBuffer = '';
    r.lifetime.abort();
    r.themeObserver?.disconnect();
    r.lossSub?.dispose();
    r.inputSub?.dispose();
    r.resizeSub?.dispose();
    // xterm owns (and disposes) successfully loaded addons.
    r.terminal.dispose();
    this.unsubscribeIfIdle();
  }

  disposeAll(): void {
    for (const id of new Set([...this.attachments.keys(), ...this.records.keys()])) this.dispose(id);
  }

  private unsubscribeIfIdle(): void {
    if (!this.attachments.size && !this.records.size) {
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.unsubLagged?.();
      this.unsubLagged = null;
      this.unsubState?.();
      this.unsubState = null;
      this.wasDisconnected = false;
    }
  }

  private resyncAll(): void {
    for (const record of this.records.values()) {
      void this.readOutput(record);
    }
  }

  private create(id: string, viewport: HTMLElement, mods: LoadedXtermModules): ManagedTerminalRecord {
    const host = document.createElement('div');
    host.className = 'h-full w-full';
    host.dataset.xtermHost = id;
    // xterm measures cells with an OffscreenCanvas. A CSS var() font shorthand
    // is invalid there even when the same value renders correctly in a DOM span.
    const mono = getComputedStyle(viewport).getPropertyValue('--flint-font-mono').trim() || undefined;
    const terminal = new mods.Terminal({
      ...terminalOptions({},mono), convertEol: false,
      theme: buildFlintXtermTheme(),
    });
    const r: ManagedTerminalRecord = {
      id, host, terminal, writer: new ReplayWriter(terminal, host), lifetime: new AbortController(), reading: false, needsRead: false, writeBuffer: '', writing: false,
    };
    this.records.set(id, r); // attach's failure path now owns partial initialization.
    const reportIfLive = (err: unknown) => {
      if (!r.lifetime.signal.aborted) reportTerminalError(err);
    };
    r.fit = new mods.FitAddon();
    terminal.loadAddon(r.fit);
    r.inputSub = terminal.onData(data => {
      this.enqueueWrite(r, data, reportIfLive);
    });
    r.resizeSub = terminal.onResize(({ cols, rows }) => {
      if (cols > 0 && rows > 0) {
        void useEngineeringSceneStore.getState().resizeTerminal(id, cols, rows).catch(reportIfLive);
      }
    });
    viewport.replaceChildren(host);
    terminal.open(host);
    const stopPreferences=watchEngineOptions('terminal', options=>{
      Object.assign(terminal.options,options);
      if(this.attachments.has(id))this.fit(r);
    }, reportIfLive, mono);
    r.lifetime.signal.addEventListener('abort',stopPreferences,{once:true});
    this.enableWebgl(r, mods);
    if (typeof MutationObserver !== 'undefined') {
      r.themeObserver = new MutationObserver(() => { terminal.options.theme = buildFlintXtermTheme(); });
      r.themeObserver.observe(document.documentElement, {
        attributes: true, attributeFilter: ['style', 'class', 'data-theme'],
      });
    }
    void this.readOutput(r);
    return r;
  }

  private enableWebgl(r: ManagedTerminalRecord, mods: LoadedXtermModules): void {
    if (!mods.WebglAddon) return;
    try {
      const addon = new mods.WebglAddon();
      r.webgl = addon;
      r.lossSub = addon.onContextLoss(() => {
        r.lossSub?.dispose();
        r.lossSub = undefined;
        r.webgl = undefined;
        addon.dispose();
        r.onRendererMode?.('dom');
      });
      r.terminal.loadAddon(addon);
    } catch {
      r.lossSub?.dispose();
      r.webgl?.dispose();
      r.lossSub = undefined;
      r.webgl = undefined;
    }
  }

  private handleEvent(event: NormalizedTerminalEvent): void {
    if (event.type === 'closed') return this.dispose(event.terminalId);
    const r = this.records.get(event.terminalId);
    if (!r) return;
    if (event.type === 'exit') {
      const suffix = event.exitCode !== null ? ` (exit ${event.exitCode})` : '';
      r.exitNotice = `\r\n\x1b[90m[进程已退出${suffix}]\x1b[0m\r\n`;
    }
    // Transports may deliver either notification or both. Neither is a
    // second writer: coalesce wakeups and consume only acknowledged offsets.
    if (event.type === 'data' || event.type === 'output' || event.type === 'exit') void this.readOutput(r);
  }

  private async readOutput(r: ManagedTerminalRecord): Promise<void> {
    r.needsRead = true;
    if (r.reading) return;
    r.reading = true;
    try {
      while (r.needsRead) {
        r.needsRead = false;
        const page = await useEngineeringSceneStore.getState().getTerminalHistoryPage(r.id, r.offset, r.lifetime.signal);
        if (r.lifetime.signal.aborted) return;
        if (page.sessionId !== r.id || !Number.isSafeInteger(page.nextOffset) ||
            !Number.isSafeInteger(page.cursor) || page.nextOffset < (r.offset ?? 0) || page.nextOffset > page.cursor ||
            (page.nextOffset < page.cursor && page.nextOffset <= (r.offset ?? 0))) {
          throw new Error('Invalid terminal replay cursor');
        }
        const chunk = page.truncated ? `${TERMINAL_RESET}${page.data}` : page.data;
        if (chunk) await r.writer.write(chunk, r.lifetime.signal);
        if (r.lifetime.signal.aborted) return;
        r.offset = page.nextOffset;
        r.needsRead ||= page.nextOffset < page.cursor;
      }
      if (r.exitNotice) {
        r.terminal.write(r.exitNotice);
        r.exitNotice = undefined;
      }
    } catch (err) {
      if (!r.lifetime.signal.aborted) reportTerminalError(err);
    } finally {
      r.reading = false;
    }
  }

  private enqueueWrite(r: ManagedTerminalRecord, data: string, onError: (err: unknown) => void): void {
    if (!data || r.lifetime.signal.aborted) return;
    r.writeBuffer += data;
    if (r.writing) return;
    r.writing = true;
    const drainWrites = async () => {
      try {
        while (r.writeBuffer && !r.lifetime.signal.aborted) {
          const chunk = r.writeBuffer;
          r.writeBuffer = '';
          try {
            await useEngineeringSceneStore.getState().writeTerminal(r.id, chunk);
          } catch (err) {
            onError(err);
          }
        }
      } finally {
        r.writing = false;
      }
    };
    void drainWrites();
  }

  private fit(r: ManagedTerminalRecord): void {
    if (!r.host.isConnected || r.host.clientWidth === 0 || r.host.clientHeight === 0) return;
    try { r.fit?.fit(); } catch { /* A hidden viewport can be 0x0. */ }
  }
}

export const terminalInstanceManager = new TerminalInstanceManager();
