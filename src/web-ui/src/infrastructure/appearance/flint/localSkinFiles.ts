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
import { MAX_SKIN_BYTES, parseSkin } from './flintSkin';
import { SkinValidationError, type FlintSkin } from './skinTypes';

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
    await this.reload();
    try {
      const stopNativeWatch = await watchDesktopAppDataDir(
        DIRECTORY,
        () => { void this.reload(true); },
        { delayMs: 250 },
      );
      if (stopNativeWatch) {
        this.stopWatching = stopNativeWatch;
        this.setSnapshot({ ...this.snapshot, watch: 'native' });
        return;
      }
    } catch (error) {
      log.debug('Native theme watch unavailable; using file metadata polling', { error });
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.reload();
    }, 2_000);
    this.stopWatching = () => window.clearInterval(timer);
    this.setSnapshot({ ...this.snapshot, watch: this.snapshot.watch === 'unavailable' ? 'unavailable' : 'polling' });
  }

  reload(force = false): Promise<void> {
    if (!hasDesktopAppDataReadDir()) return Promise.resolve();
    this.queued = this.queued.then(() => this.scan(force));
    return this.queued;
  }

  dispose(): void {
    this.stopWatching?.();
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
