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
  flushSave: () => void;
  reload: () => Promise<void>;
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

type DocumentActions = Pick<UseAgentIdentityDocumentResult, 'updateField' | 'flushSave' | 'reload' | 'resetPersonaFiles'>;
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

// An immediate reopen mounts a different hook instance. Its first read must
// still wait for the departing editor's flush to this exact device and file.
const fileWrites = new Map<string, Promise<void>>();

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
    const fileKey = surface.key(workspaceId, identityFilePath);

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
    function flushPendingSave() {
      if (saveTimer === undefined) return;
      cancelSaveTimer();
      const snapshot = state.document;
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
          log.error('Failed to save identity document', { workspaceId, identityFilePath, error });
          if (state.document === snapshot) {
            update({ saveStatus: 'error', error: error instanceof Error ? error.message : String(error) });
          }
        }
      };
      // Older slow writes must finish before a newer snapshot of this file.
      const previous = fileWrites.get(fileKey);
      const pending = previous ? previous.then(write) : write();
      fileWrites.set(fileKey, pending);
      void pending.then(() => {
        if (fileWrites.get(fileKey) === pending) fileWrites.delete(fileKey);
      });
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
          const pending = fileWrites.get(fileKey);
          if (pending) await pending;
          if (!active || !surface.isCurrent()) return;
          await workspaceAPI.resetWorkspacePersonaFiles(workspaceId);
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
      flushPendingSave();
    };
  }, [target]);

  const updateField = useCallback<DocumentActions['updateField']>(
    (field, value) => target.actions?.updateField(field, value), [target],
  );
  const flushSave = useCallback(() => target.actions?.flushSave(), [target]);
  const reload = useCallback(async () => target.actions?.reload(), [target]);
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
    openInEditor,
    resetPersonaFiles,
  };
}
