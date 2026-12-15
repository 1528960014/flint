import { daemonSdk, type DirectoryEntryNode, type WorkspaceFileScope } from '@/daemon-sdk';
import type { WorkbenchFiles } from '../contracts/fileExecution';
import { errMsg, sortDirectoryEntries } from './engineeringSceneHelpers';

export interface DirectorySliceState {
  editorSuspended: boolean;
  directoryOwner: string | null;
  directoryCache: Record<string, DirectoryEntryNode[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  fileTreeError: string | null;
}

export interface DirectorySliceActions {
  loadDirectory: (
    dirPath: string,
    force?: boolean,
    signal?: AbortSignal,
    scope?: WorkspaceFileScope,
    owner?: WorkbenchFiles,
  ) => Promise<DirectoryEntryNode[]>;
  toggleDirectory: (dirPath: string, scope?: WorkspaceFileScope, owner?: WorkbenchFiles) => Promise<void>;
}

const clearLoadingDir = (dirPath: string, loadingDirs: Record<string, boolean>) => {
  const next = { ...loadingDirs };
  delete next[dirPath];
  return next;
};

export function createDirectorySlice<S extends DirectorySliceState & DirectorySliceActions>(
  set: (partial: Partial<S> | ((state: S) => Partial<S>)) => void,
  get: () => S,
) {
  const directories = new Map<string, symbol>();

  const actions: DirectorySliceActions = {
    async loadDirectory(dirPath, force = false, signal, scope, owner) {
      if (!dirPath || signal?.aborted || get().editorSuspended) return [];
      try { owner?.assertCurrent(); } catch (e) { set({ fileTreeError: errMsg(e) } as Partial<S>); return []; }
      if (get().directoryOwner !== (owner?.key ?? null)) {
        directories.clear();
        set({ directoryOwner: owner?.key ?? null, directoryCache: {}, loadingDirs: {}, expandedDirs: {} } as Partial<S>);
      }
      const cached = get().directoryCache[dirPath];
      if (!force && cached) return cached;
      const token = Symbol();
      directories.set(dirPath, token);
      const current = () => directories.get(dirPath) === token;
      const stop = () => {
        if (!current()) return;
        directories.delete(dirPath);
        set(s => ({ loadingDirs: clearLoadingDir(dirPath, s.loadingDirs) } as Partial<S>));
      };
      signal?.addEventListener('abort', stop, { once: true });
      set(s => ({ loadingDirs: { ...s.loadingDirs, [dirPath]: true }, fileTreeError: null } as Partial<S>));
      try {
        const nodes: DirectoryEntryNode[] = [];
        let offset = 0;
        for (;;) {
          const page = await daemonSdk.workspace.listDirectoryChildren(dirPath, { ...scope, offset, limit: 500 }, signal);
          owner?.assertCurrent();
          if (!current() || signal?.aborted) return [];
          nodes.push(...page.entries);
          if (!page.hasMore) break;
          if (page.nextOffset === undefined || page.nextOffset <= offset) throw new Error('Directory pagination did not advance');
          offset = page.nextOffset;
        }
        const entries = sortDirectoryEntries(nodes);
        set(s => ({ directoryCache: { ...s.directoryCache, [dirPath]: entries } } as Partial<S>));
        return entries;
      } catch (err) {
        if (current() && !signal?.aborted) set({ fileTreeError: errMsg(err) } as Partial<S>);
        return get().directoryCache[dirPath] ?? [];
      } finally {
        signal?.removeEventListener('abort', stop);
        stop();
      }
    },

    async toggleDirectory(dirPath, scope, owner) {
      if (get().editorSuspended) return;
      const expanded = !get().expandedDirs[dirPath];
      set(s => ({ expandedDirs: { ...s.expandedDirs, [dirPath]: expanded } } as Partial<S>));
      if (expanded && !get().directoryCache[dirPath]) await get().loadDirectory(dirPath, false, undefined, scope, owner);
    },
  };

  return { actions, clearDirectories: () => directories.clear() };
}
