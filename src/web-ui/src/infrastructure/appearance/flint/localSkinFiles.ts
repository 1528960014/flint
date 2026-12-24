/// <reference types="vitest/importMeta" />
import {
  ensureDesktopAppDataDir,
  hasDesktopAppDataFullFs,
  hasDesktopAppDataReadDir,
  isElectronDesktopHost,
  lstatDesktopAppData,
  readDesktopAppDataDir,
  readDesktopAppDataFile,
  watchDesktopAppDataDir,
} from '@/infrastructure/desktop-host';
import { createLogger } from '@/shared/utils/logger';
import { MAX_SKIN_BYTES, SkinValidationError, type FlintSkin } from './skinTypes';

const log = createLogger('LocalSkinFiles');
const DIRECTORY = 'themes';
const state = { watch: 'idle', issues: [] } as LocalSkinFilesSnapshot;

interface LocalSkinFilesSnapshot {
  watch: 'idle' | 'native' | 'polling' | 'unavailable';
  issues: readonly { file: string; error: unknown }[];
}

/** Uses the controller's app data, never its current workspace or active peer. */
export class LocalSkinFiles {
  private snapshot = state;
  private listeners = new Set<() => void>();
  private cache = new Map<string, { size: number; modified: number | undefined; error?: unknown }>();
  private queued: Promise<void> = Promise.resolve();
  private stopWatching: (() => void) | undefined;
  private started = false;

  constructor(private readonly upsert: (skin: FlintSkin, id: string) => Promise<unknown>) {}

  readonly getSnapshot = () => this.snapshot;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async start(): Promise<void> {
    if (this.started || !hasDesktopAppDataReadDir()) return;
    this.started = true;
    let generation = 0;
    let unlisten: (() => void) | null = null;
    let timer: number | undefined;
    let retryMs = 2_000;

    const detach = () => {
      window.clearTimeout(timer);
      unlisten?.();
      unlisten = null;
    };
    const recover = (forceOnRetry = false) => {
      ++generation;
      detach();
      if (this.snapshot.watch !== 'unavailable') {
        this.setSnapshot({ ...this.snapshot, watch: 'polling' });
      }
      if (document.visibilityState === 'visible') scheduleRetry(forceOnRetry);
    };
    const attach = async (force: boolean) => {
      const current = ++generation;
      detach();
      const scan = async (forceRead: boolean) => {
        await this.reload(forceRead);
        if (current !== generation) return;
        if (!unlisten || this.snapshot.watch === 'unavailable') recover();
        else retryMs = 2_000;
      };
      try {
        const stop = await watchDesktopAppDataDir(DIRECTORY, () => {
          if (current === generation) void scan(true);
        }, {
          delayMs: 250,
          onInvalidated: () => { if (current === generation) recover(true); },
        });
        // A dispose, restore, or native error can race subscription setup.
        if (current !== generation) { stop?.(); return; }
        unlisten = stop;
      } catch (error) {
        if (current !== generation) return;
        log.debug('Native theme watch unavailable; retrying with backoff', { error });
      }
      this.setSnapshot({ ...this.snapshot, watch: unlisten ? 'native' : 'polling' });
      // Subscribe first, then scan. No interval or health-check IPC on success.
      await scan(force);
    };
    function scheduleRetry(forceOnRetry: boolean) {
      timer = window.setTimeout(() => {
        if (document.visibilityState === 'visible') void attach(forceOnRetry);
      }, retryMs);
      retryMs = Math.min(60_000, retryMs * 2);
    }
    const resume = () => {
      if (document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { void attach(true); }, 50);
    };
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', pageShow);
    this.stopWatching = () => {
      ++generation;
      detach();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', pageShow);
    };
    await attach(false);
  }

  reload(force = false): Promise<void> {
    if (!hasDesktopAppDataReadDir()) return Promise.resolve();
    const owner = this.stopWatching;
    this.queued = this.queued.then(() => owner === this.stopWatching ? this.scan(force) : undefined);
    return this.queued;
  }

  dispose(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.started = false;
  }

  private async scan(force: boolean): Promise<void> {
    if (!hasDesktopAppDataFullFs()) {
      if (isElectronDesktopHost()) {
        this.setSnapshot({ watch: 'unavailable', issues: [] });
      }
      return;
    }
    const issues: LocalSkinFilesSnapshot['issues'][number][] = [];
    try {
      await ensureDesktopAppDataDir(DIRECTORY);
      const root = await lstatDesktopAppData(DIRECTORY);
      if (root && (!root.isDirectory || root.isSymlink)) {
        throw new Error('Themes path must be a real directory');
      }
      const seen = new Set<string>();
      for (const entry of await readDesktopAppDataDir(DIRECTORY)) {
        if (!entry.isFile || entry.isSymlink || !/\.json$/i.test(entry.name)) continue;
        const filename = entry.name;
        if (/[/\\]/.test(filename)) continue;
        seen.add(filename);
        const relativePath = `${DIRECTORY}/${filename}`;
        try {
          const stat = await lstatDesktopAppData(relativePath);
          if (stat && (!stat.isFile || stat.isSymlink)) continue;
          const size = stat ? stat.size : (entry.size ?? 0);
          const modified = stat ? stat.mtimeMs : entry.mtimeMs;
          const previous = this.cache.get(filename);
          if (!force && previous && previous.size === size && previous.modified === modified) {
            if (previous.error) issues.push({ file: filename, error: previous.error });
            continue;
          }
          let error: unknown;
          try {
            if (size > MAX_SKIN_BYTES) throw new SkinValidationError('size');
            const buffer = await readDesktopAppDataFile(
              relativePath,
              stat ? { expectedSize: stat.size } : undefined,
            );
            if (buffer.byteLength > MAX_SKIN_BYTES) throw new SkinValidationError('size');
            const { parseSkin } = await import('./flintSkin');
            const { skin } = parseSkin(
              new TextDecoder('utf-8', { fatal: true }).decode(buffer),
              filename.slice(0, -5),
            );
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(filename));
            const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            await this.upsert(skin, `flint-file-${key}`);
          } catch (caught) {
            error = caught;
            issues.push({ file: filename, error });
          }
          this.cache.set(filename, { size, modified, error });
        } catch (error) {
          issues.push({ file: filename, error });
        }
      }
      for (const filename of this.cache.keys()) {
        if (!seen.has(filename)) this.cache.delete(filename);
      }
      this.setSnapshot({ watch: this.snapshot.watch === 'unavailable' ? 'polling' : this.snapshot.watch, issues });
    } catch (error) {
      this.setSnapshot({ watch: 'unavailable', issues: [{ file: DIRECTORY, error }] });
    }
  }

  private setSnapshot(snapshot: LocalSkinFilesSnapshot): void {
    if (this.snapshot.watch === snapshot.watch && !this.snapshot.issues.length && !snapshot.issues.length) return;
    this.snapshot = snapshot;
    this.listeners.forEach(listener => listener());
  }
}

// In-source Vitest fixture: exercise the actual controller bridge, not a copy of
// the watch/retry loop. Include this module via Vitest's includeSource option.
if (import.meta.env.MODE === 'test' && import.meta.vitest) {
  const { it, expect, vi, afterEach } = import.meta.vitest;

  const setup = () => {
    vi.useFakeTimers();
    let content: string | null = null;
    const readDir = vi.fn(async () => content === null ? [] : [{
      name: 'skin.json', isFile: true, isDirectory: false, isSymlink: false, size: 80, mtimeMs: 12,
    }]);
    let deliver: ((event: 'changed' | 'invalidated') => void) | undefined;
    const unlisten = vi.fn();
    const watchThemes = vi.fn(async (cb: NonNullable<typeof deliver>) => {
      deliver = cb;
      return unlisten;
    });
    const fs = {
      exists: vi.fn(async () => true), mkdir: vi.fn(), readDir,
      readFile: vi.fn(async () => new TextEncoder().encode(content ?? '')), watchThemes,
    };
    const path = { appDataDir: vi.fn(async () => '/controller'), join: vi.fn(async (...s: string[]) => s.join('/')) };
    vi.stubGlobal('window', Object.assign(new EventTarget(), {
      setTimeout, clearTimeout, setInterval, clearInterval,
      __FLINT_DESKTOP_HOST__: { host: 'electron', transport: { invoke: vi.fn(), listen: vi.fn() }, fs, path },
    }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    vi.stubGlobal('crypto', { subtle: { digest: async () => new ArrayBuffer(32) } });
    const upsert = vi.fn(async (_skin: FlintSkin, _id: string) => {});
    const files = new LocalSkinFiles(upsert);
    const calls = () => [...Object.values(fs), ...Object.values(path)].map(fn => fn.mock.calls.length);
    const change = async (value: string | null) => {
      content = value;
      deliver?.('changed');
      await vi.advanceTimersByTimeAsync(0);
    };
    return { files, fs, upsert, calls, change, unlisten, invalidate: () => deliver?.('invalidated') };
  };

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('has zero steady-state theme IPC and processes add, same-stamp edit, delete and recreate', async () => {
    const { files, fs, upsert, calls, change } = setup();
    try {
      await files.start();
      expect(fs.readDir).toHaveBeenCalledTimes(1);
      expect(files.getSnapshot().watch).toBe('native');
      const idle = calls();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls()).toEqual(idle);
      const skin = (name: string) => JSON.stringify({ schema: 'flint.skin', version: 1, name, appearance: 'dark', colors: {} });
      await change(skin('A'));
      await change(skin('B'));
      expect(upsert.mock.calls.map(([s]) => s.name)).toEqual(['A', 'B']);
      await change('{');
      expect(files.getSnapshot().issues).toHaveLength(1);
      await change(null);
      expect(files.getSnapshot().issues).toHaveLength(0);
      await change(skin('C'));
      expect(upsert.mock.calls.map(([s]) => s.name)).toEqual(['A', 'B', 'C']);
    } finally { files.dispose(); }
  });

  it('backs off on native loss, reattaches on restore and stops scanning once healthy', async () => {
    const { files, fs, unlisten, invalidate, calls } = setup();
    try {
      await files.start();
      fs.watchThemes.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
      invalidate();
      expect(unlisten).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fs.readDir).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fs.readDir).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(fs.readDir).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fs.readDir).toHaveBeenCalledTimes(3);
      expect(files.getSnapshot().watch).toBe('polling');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(50);
      expect(files.getSnapshot().watch).toBe('native');
      expect(fs.readDir).toHaveBeenCalledTimes(4);
      const idle = calls();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls()).toEqual(idle);
    } finally { files.dispose(); }
    const disposed = calls();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls()).toEqual(disposed);
  });
}
