import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { getActiveSurfaceScope, onSurfaceActivated, type SurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { ideControl } from '@/shared/services/ide-control';
import { createLogger } from '@/shared/utils/logger';
import { normalizePath } from '@/shared/utils/pathUtils';
import {
  EMPTY_IDENTITY_DOCUMENT,
  getIdentityFilePath,
  parseIdentityDocument,
  serializeIdentityDocument,
  type IdentityDocument,
} from './identityDocument';

const log = createLogger('AgentIdentityDocument');
const AUTOSAVE_DEBOUNCE_MS = 800;
const WATCHER_RELOAD_DEBOUNCE_MS = 300;
const SELF_WRITE_SUPPRESS_MS = 1200;

export type IdentitySaveStatus =
  | 'idle'
  | 'loading'
  | 'saving'
  | 'saved'
  | 'error'
  | 'external-update';

function isFileMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /does not exist|no such file|not found/i.test(message);
}

export interface UseAgentIdentityDocumentResult {
  identityFilePath: string;
  document: IdentityDocument;
  originalDocument: IdentityDocument;
  loading: boolean;
  error: string | null;
  saveStatus: IdentitySaveStatus;
  hasUnsavedChanges: boolean;
  hasExternalUpdate: boolean;
  updateField: <K extends keyof IdentityDocument>(field: K, value: IdentityDocument[K]) => void;
  flushSave: () => Promise<boolean>;
  reload: () => Promise<void>;
  /** 外部源码编辑器写完 IDENTITY.md 后直接同步 Hook 基线，避免二次回读失败导致旧基线滞留。 */
  syncFromWrittenContent: (content: string) => void;
  openInEditor: () => Promise<void>;
  resetPersonaFiles: () => Promise<void>;
}

/// The assistant workspace that owns IDENTITY.md. The ID selects the
/// workspace for every file command; the root path only builds the file path
/// and scopes the change watcher.
export interface AgentIdentityWorkspaceRef {
  id: string;
  rootPath: string;
}

type DocumentActions = Pick<
  UseAgentIdentityDocumentResult,
  'updateField' | 'flushSave' | 'reload' | 'syncFromWrittenContent' | 'resetPersonaFiles'
>;
type DocumentState = Pick<UseAgentIdentityDocumentResult,
  'document' | 'originalDocument' | 'loading' | 'error' | 'saveStatus' | 'hasExternalUpdate'
>;

const EMPTY_STATE: DocumentState = {
  document: EMPTY_IDENTITY_DOCUMENT,
  originalDocument: EMPTY_IDENTITY_DOCUMENT,
  loading: false,
  error: null,
  saveStatus: 'idle',
  hasExternalUpdate: false,
};

function sameContent(a: IdentityDocument, b: IdentityDocument): boolean {
  return a === b || serializeIdentityDocument(a) === serializeIdentityDocument(b);
}

type FileChange = { path: string; kind: string; from?: string };

// An immediate reopen mounts a different hook instance, and the inline persona
// source editor also writes IDENTITY.md. Every reader/writer shares this
// per-surface, per-file barrier so no two writes or reads race on IDENTITY.md.
const fileWrites = new Map<string, Promise<void>>();

function comparableIdentityFilePath(path: string): string {
  return normalizePath(path).replace(/\\/g, '/').replace(/\/+$/, '');
}

function buildIdentityFileKey(
  surface: SurfaceScope,
  workspaceId: string,
  identityFilePath: string,
): string {
  return surface.key(workspaceId, comparableIdentityFilePath(identityFilePath));
}

/** 等待指定工作区的 IDENTITY.md 在途写入全部结束。 */
export async function waitForIdentityFileIdle(
  workspaceId: string,
  identityFilePath: string,
): Promise<void> {
  if (!workspaceId || !identityFilePath) return;
  const key = buildIdentityFileKey(getActiveSurfaceScope(), workspaceId, identityFilePath);
  const pending = fileWrites.get(key);
  if (pending) {
    await pending.catch(() => {});
  }
}

/** 在指定工作区的 IDENTITY.md 共享串行屏障下执行写入/重置任务。 */
export function runWithIdentityFileLock<T>(
  workspaceId: string,
  identityFilePath: string,
  task: () => Promise<T>,
): Promise<T> {
  if (!workspaceId || !identityFilePath) {
    return task();
  }
  const key = buildIdentityFileKey(getActiveSurfaceScope(), workspaceId, identityFilePath);
  const previous = fileWrites.get(key);
  const run = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(task);
  const barrier = run.then(
    () => undefined,
    () => undefined,
  );
  fileWrites.set(key, barrier);
  void barrier.then(() => {
    if (fileWrites.get(key) === barrier) {
      fileWrites.delete(key);
    }
  });
  return run;
}

function watchIdentityFile(rootPath: string, surface: SurfaceScope, onChange: () => void): () => void {
  let active = true;
  let unlisten: (() => void) | undefined;
  const comparablePath = (path: string) => normalizePath(path).replace(/\\/g, '/').replace(/\/+$/, '');

  const subscribe = async () => {
    let root = rootPath;
    try {
      const { resolvedPath } = await workspaceAPI.getFileMetadata(rootPath);
      if (resolvedPath?.trim()) root = resolvedPath;
    } catch {
      // Roots without metadata still receive notifications at the logical path.
    }
    if (!active || !surface.isCurrent()) return;
    const file = comparablePath(getIdentityFilePath(root));
    unlisten = api.listen<FileChange[]>('file-system-changed', (events) => {
      if (active && surface.isCurrent() && events.some(({ path, from, kind }) =>
        comparablePath(path) === file || (kind === 'rename' && from && comparablePath(from) === file)
      )) onChange();
    });
  };
  void subscribe().catch((error) => log.error('Failed to watch identity document', { rootPath, error }));
  return () => {
    active = false;
    unlisten?.();
  };
}

export function useAgentIdentityDocument(
  workspace: AgentIdentityWorkspaceRef | null
): UseAgentIdentityDocumentResult {
  const workspaceId = workspace?.id ?? '';
  const workspacePath = workspace?.rootPath ?? '';
  const surface = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const target = useMemo(() => ({
    workspaceId,
    workspacePath,
    surface,
    identityFilePath: workspaceId && workspacePath ? getIdentityFilePath(workspacePath) : '',
    actions: null as DocumentActions | null,
  }), [workspaceId, workspacePath, surface]);
  const [snapshot, setSnapshot] = useState({ target, state: EMPTY_STATE });
  const view = snapshot.target === target ? snapshot.state : EMPTY_STATE;

  useLayoutEffect(() => {
    const { workspaceId, workspacePath, identityFilePath, surface } = target;
    let active = true;
    let state = EMPTY_STATE;
    let readVersion = 0;
    let editVersion = 0;
    let hasBaseline = false;
    let suppressWatcherUntil = 0;
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    let savedStatusTimer: ReturnType<typeof setTimeout> | undefined;
    const fileKey = buildIdentityFileKey(surface, workspaceId, identityFilePath);

    function update(patch: Partial<DocumentState>) {
      state = { ...state, ...patch };
      if (active && surface.isCurrent()) setSnapshot({ target, state });
    }

    function cancelSaveTimer() {
      clearTimeout(saveTimer);
      saveTimer = undefined;
    }

    // Edits enter this scope synchronously, even if React batches the edit and
    // unmount. Cleanup drains the same timer to the same file, never to new props.
    function flushPendingSave(): Promise<boolean> {
      if (saveTimer === undefined) {
        const inFlight = fileWrites.get(fileKey);
        return inFlight
          ? inFlight.then(() => state.saveStatus !== 'error')
          : Promise.resolve(state.saveStatus !== 'error');
      }
      cancelSaveTimer();
      const snapshot = state.document;
      let succeeded = true;
      const write = async () => {
        if (!surface.isCurrent() || sameContent(snapshot, state.originalDocument)) return;
        update({ saveStatus: 'saving' });
        try {
          await workspaceAPI.writeWorkspaceFile(workspaceId, identityFilePath, serializeIdentityDocument(snapshot));
          suppressWatcherUntil = Date.now() + SELF_WRITE_SUPPRESS_MS;
          update({ originalDocument: snapshot });
          if (!active || state.document !== snapshot) return;
          update({ saveStatus: 'saved', error: null, hasExternalUpdate: false });
          clearTimeout(savedStatusTimer);
          savedStatusTimer = setTimeout(() => {
            if (state.saveStatus === 'saved') update({ saveStatus: 'idle' });
          }, 1500);
        } catch (error) {
          succeeded = false;
          log.error('Failed to save identity document', { workspaceId, identityFilePath, error });
          if (state.document === snapshot) {
            update({ saveStatus: 'error', error: error instanceof Error ? error.message : String(error) });
          }
        }
      };
      // Older slow writes must finish before a newer snapshot of this file.
      // 无在途写时直接同步启动 write()，保持卸载 flush 的即时触发语义。
      const previous = fileWrites.get(fileKey);
      const pending = previous ? previous.then(write) : write();
      fileWrites.set(fileKey, pending);
      void pending.then(() => {
        if (fileWrites.get(fileKey) === pending) fileWrites.delete(fileKey);
      });
      return pending.then(() => succeeded);
    }

    async function reload() {
      const version = ++readVersion;
      const editsAtStart = editVersion;
      const current = () => active && surface.isCurrent() && version === readVersion;
      update({ loading: true, saveStatus: 'loading', error: null });
      try {
        const pending = fileWrites.get(fileKey);
        if (pending) await pending;
        if (!current()) return;
        const content = await workspaceAPI.readWorkspaceFile(workspaceId, identityFilePath);
        if (!current() || editsAtStart !== editVersion) return;
        const document = parseIdentityDocument(content);
        hasBaseline = true;
        cancelSaveTimer();
        update({ document, originalDocument: document, hasExternalUpdate: false, saveStatus: 'idle' });
      } catch (error) {
        if (!current() || editsAtStart !== editVersion) return;
        if (isFileMissingError(error)) {
          hasBaseline = true;
          cancelSaveTimer();
          update(EMPTY_STATE);
        } else {
          // 回读失败时使旧基线失效，防止旧快照继续回写覆盖磁盘上已保存的源码内容
          hasBaseline = false;
          cancelSaveTimer();
          log.error('Failed to load identity document', { workspaceId, identityFilePath, error });
          update({ saveStatus: 'error', error: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        if (current()) update({ loading: false });
      }
    }

    if (!identityFilePath) {
      setSnapshot({ target, state });
      return;
    }

    target.actions = {
      reload,
      syncFromWrittenContent(content: string) {
        if (!active || !surface.isCurrent()) return;
        ++readVersion;
        ++editVersion;
        cancelSaveTimer();
        clearTimeout(reloadTimer);
        suppressWatcherUntil = Date.now() + SELF_WRITE_SUPPRESS_MS;
        const document = parseIdentityDocument(content);
        hasBaseline = true;
        update({
          document,
          originalDocument: document,
          loading: false,
          hasExternalUpdate: false,
          saveStatus: 'idle',
          error: null,
        });
      },
      flushSave: flushPendingSave,
      updateField(field, value) {
        // The initial empty render is not proof that the file itself is empty.
        if (!hasBaseline || !surface.isCurrent()) return;
        ++editVersion;
        update({ document: { ...state.document, [field]: value }, saveStatus: 'idle', error: null });
        cancelSaveTimer();
        saveTimer = setTimeout(flushPendingSave, AUTOSAVE_DEBOUNCE_MS);
      },
      async resetPersonaFiles() {
        ++readVersion;
        cancelSaveTimer();
        clearTimeout(reloadTimer);
        update({ loading: true, saveStatus: 'loading', error: null });
        try {
          await runWithIdentityFileLock(workspaceId, identityFilePath, async () => {
            if (!active || !surface.isCurrent()) return;
            await workspaceAPI.resetWorkspacePersonaFiles(workspaceId);
          });
          if (!active) return;
          suppressWatcherUntil = Date.now() + SELF_WRITE_SUPPRESS_MS;
          await reload();
        } catch (error) {
          log.error('Failed to reset workspace persona files', { workspaceId, error });
          update({ loading: false, saveStatus: 'error', error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
    };

    void reload();
    const unwatch = watchIdentityFile(workspacePath, surface, () => {
      if (Date.now() < suppressWatcherUntil) return;
      if (!sameContent(state.document, state.originalDocument)) {
        update({ hasExternalUpdate: true, saveStatus: 'external-update' });
        return;
      }
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        if (sameContent(state.document, state.originalDocument)) void reload();
      }, WATCHER_RELOAD_DEBOUNCE_MS);
    });

    return () => {
      active = false;
      target.actions = null;
      unwatch();
      clearTimeout(reloadTimer);
      clearTimeout(savedStatusTimer);
      void flushPendingSave();
    };
  }, [target]);

  const updateField = useCallback<DocumentActions['updateField']>(
    (field, value) => target.actions?.updateField(field, value), [target],
  );
  const flushSave = useCallback<DocumentActions['flushSave']>(
    async () => (target.actions ? target.actions.flushSave() : true),
    [target],
  );
  const reload = useCallback(async () => target.actions?.reload(), [target]);
  const syncFromWrittenContent = useCallback(
    (content: string) => target.actions?.syncFromWrittenContent(content),
    [target],
  );
  const resetPersonaFiles = useCallback(async () => target.actions?.resetPersonaFiles(), [target]);
  const openInEditor = useCallback(async () => {
    if (target.identityFilePath) await ideControl.navigation.goToFile(target.identityFilePath);
  }, [target]);
  const hasUnsavedChanges = useMemo(
    () => !sameContent(view.document, view.originalDocument), [view.document, view.originalDocument],
  );

  return {
    ...view,
    identityFilePath: target.identityFilePath,
    hasUnsavedChanges,
    updateField,
    flushSave,
    reload,
    syncFromWrittenContent,
    openInEditor,
    resetPersonaFiles,
  };
}
