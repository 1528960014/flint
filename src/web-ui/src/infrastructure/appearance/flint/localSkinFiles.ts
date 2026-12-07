import { BaseDirectory, exists, lstat, mkdir, open, readDir, watch } from '@tauri-apps/plugin-fs';
import { getDesktopHostBridge } from '@/infrastructure/desktop-host';
import { isTauriRuntime } from '@/infrastructure/runtime/environment';
import { createLogger } from '@/shared/utils/logger';
import { MAX_SKIN_BYTES, parseSkin } from './flintSkin';
import { SkinValidationError, type FlintSkin } from './skinTypes';

const log = createLogger('LocalSkinFiles');
const DIRECTORY = 'themes';
const OPTIONS = { baseDir: BaseDirectory.AppData };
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
    const electronBridge = getDesktopHostBridge();
    if (this.started || (!isTauriRuntime() && !electronBridge?.fs?.readDir)) return;
    this.started = true;
    await this.reload();
    if (electronBridge) {
      const timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') void this.reload();
      }, 2_000);
      this.stopWatching = () => window.clearInterval(timer);
      this.setSnapshot({ ...this.snapshot, watch: this.snapshot.watch === 'unavailable' ? 'unavailable' : 'polling' });
      return;
    }
    try {
      this.stopWatching = await watch(DIRECTORY, event => {
        if (typeof event.type === 'object' && 'access' in event.type) return;
        if (typeof event.type === 'object' && 'modify' in event.type
          && event.type.modify.kind === 'metadata' && event.type.modify.mode === 'access-time') return;
        void this.reload(true);
      }, { ...OPTIONS, delayMs: 250 });
      this.setSnapshot({ ...this.snapshot, watch: 'native' });
    } catch (error) {
      log.debug('Native theme watch unavailable; using file metadata polling', { error });
      const timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') void this.reload();
      }, 2_000);
      this.stopWatching = () => window.clearInterval(timer);
      this.setSnapshot({ ...this.snapshot, watch: this.snapshot.watch === 'unavailable' ? 'unavailable' : 'polling' });
    }
  }

  reload(force = false): Promise<void> {
    if (!isTauriRuntime() && !getDesktopHostBridge()?.fs?.readDir) return Promise.resolve();
    this.queued = this.queued.then(() => this.scan(force));
    return this.queued;
  }

  dispose(): void {
    this.stopWatching?.();
  }

  private async scan(force: boolean): Promise<void> {
    const electronBridge = getDesktopHostBridge();
    if (electronBridge?.fs?.readDir && electronBridge.fs.readFile && electronBridge.path?.appDataDir) {
      await this.scanElectron(electronBridge, force);
      return;
    }
    const issues: LocalSkinFilesSnapshot['issues'][number][] = [];
    try {
      if (!await exists(DIRECTORY, OPTIONS)) await mkdir(DIRECTORY, { ...OPTIONS, recursive: true });
      const root = await lstat(DIRECTORY, OPTIONS);
      if (!root.isDirectory || root.isSymlink) throw new Error('Themes path must be a real directory');
      const seen = new Set<string>();
      for (const entry of await readDir(DIRECTORY, OPTIONS)) {
        if (!entry.isFile || entry.isSymlink || !/\.json$/i.test(entry.name)) continue;
        const filename = entry.name;
        if (/[/\\]/.test(filename)) continue;
        seen.add(filename);
        const path = `${DIRECTORY}/${filename}`;
        try {
          const info = await lstat(path, OPTIONS);
          if (!info.isFile || info.isSymlink) continue;
          const modified = info.mtime?.getTime();
          const previous = this.cache.get(filename);
          if (!force && previous && previous.size === info.size && previous.modified === modified) {
            if (previous.error) issues.push({ file: filename, error: previous.error });
            continue;
          }
          let error: unknown;
          try {
            if (info.size > MAX_SKIN_BYTES) throw new SkinValidationError('size');
            const file = await open(path, { ...OPTIONS, read: true });
            const buffer = new Uint8Array(info.size + 1);
            let offset = 0;
            try {
              while (offset < buffer.length) {
                const read = await file.read(buffer.subarray(offset));
                if (!read) break;
                offset += read;
              }
            } finally {
              await file.close();
            }
            if (offset !== info.size) throw new Error('Themes file changed while it was being read');
            const { skin } = parseSkin(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)), filename.slice(0, -5));
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(filename));
            const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            await this.upsert(skin, `flint-file-${key}`);
          } catch (caught) {
            error = caught;
            issues.push({ file: filename, error });
          }
          this.cache.set(filename, { size: info.size, modified, error });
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

  private async scanElectron(
    bridge: NonNullable<ReturnType<typeof getDesktopHostBridge>>,
    force: boolean,
  ): Promise<void> {
    const issues: LocalSkinFilesSnapshot['issues'][number][] = [];
    try {
      const appData = await bridge.path!.appDataDir!();
      const themesDir = await bridge.path!.join(appData, DIRECTORY);
      if (bridge.fs!.exists && bridge.fs!.mkdir && !(await bridge.fs!.exists(themesDir))) {
        await bridge.fs!.mkdir(themesDir, { recursive: true });
      }
      const seen = new Set<string>();
      for (const entry of await bridge.fs!.readDir!(themesDir)) {
        if (!entry.isFile || entry.isSymlink || !/\.json$/i.test(entry.name)) continue;
        const filename = entry.name;
        if (/[/\\]/.test(filename)) continue;
        seen.add(filename);
        try {
          const modified = entry.mtimeMs;
          const size = entry.size ?? 0;
          const previous = this.cache.get(filename);
          if (!force && previous && previous.size === size && previous.modified === modified) {
            if (previous.error) issues.push({ file: filename, error: previous.error });
            continue;
          }
          let error: unknown;
          try {
            if (size > MAX_SKIN_BYTES) throw new SkinValidationError('size');
            const fullPath = await bridge.path!.join(themesDir, filename);
            const buffer = await bridge.fs!.readFile!(fullPath);
            if (buffer.byteLength > MAX_SKIN_BYTES) throw new SkinValidationError('size');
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
