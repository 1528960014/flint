import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { daemonSdk, type WorkspaceInfo } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { prepareWorkspaceEditorExit, type EditorScope } from '../draftGuard';
import { fileInWorkspace, workspaceRootKey } from './engineeringSceneHelpers';

export interface WorkspaceStoreState {
  workspacesById: Record<string, WorkspaceInfo>;
  openedIds: string[];
  recentWorkspaces: WorkspaceInfo[];
  assistantWorkspaces: WorkspaceInfo[];
  assistantDirectoryStatus: 'unloaded' | 'loading' | 'ready' | 'error';
  assistantDirectoryError: string | null;
  refreshAssistantDirectory: (signal?: AbortSignal) => Promise<void>;
  activeWorkspaceId: string | null;
  loading: boolean;
  initialized: boolean;
  error: string | null;
  hydrate: (signal?: AbortSignal) => Promise<void>;
  refreshRecent: (signal?: AbortSignal) => Promise<void>;
  openWorkspace: (rootPath: string) => Promise<WorkspaceInfo>;
  activateRegisteredRemote: (workspace: WorkspaceInfo, assertCurrent: () => void) => Promise<void>;
  switchWorkspace: (workspaceId: string) => Promise<void>;
  closeWorkspace: (workspaceId: string) => Promise<void>;
  createAssistantWorkspace: (
    name: string,
    options?: Record<string, unknown>,
  ) => Promise<WorkspaceInfo>;
  deleteAssistantWorkspace: (workspaceId: string) => Promise<void>;
  upsertWorkspaceLocal: (workspace: WorkspaceInfo) => void;
  reset: () => void;
}

const cancelled = () => new DOMException('Workspace change cancelled', 'AbortError');

function ownedBy(state: WorkspaceStoreState, id: string | null): EditorScope {
  const root = id ? state.workspacesById[id]?.rootPath : undefined;
  return file => id !== null && fileInWorkspace(file, id, root);
}

function publishActive(state: WorkspaceStoreState) {
  const active = selectActiveWorkspace(state);
  if (active) domainEventBus.emit('workspace:activated', { workspaceId: active.id, rootPath: active.rootPath });
}

function indexWorkspaces(
  ...groups: ReadonlyArray<readonly WorkspaceInfo[]>
): Record<string, WorkspaceInfo> {
  const map: Record<string, WorkspaceInfo> = {};
  for (const group of groups) {
    for (const item of group) {
      map[item.id] = item;
    }
  }
  return map;
}

function dedupeIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

export const useWorkspaceStore = create<WorkspaceStoreState>()(
  subscribeWithSelector((set, get) => {
    let directorySeq = 0;
    let hydration: AbortController | null = null;
    let mutation: AbortController | null = null;

    // Hold the lease across both consent and RPC. Never queue a second action
    // with the first caller's permission or publish an older startup snapshot.
    async function change<T>(ownerId: string | null, rpc: () => Promise<T>, apply: (value: T) => void): Promise<T> {
      if (mutation) throw cancelled();
      const controller = new AbortController();
      mutation = controller;
      hydration?.abort();
      const before = get();
      const current = () => !controller.signal.aborted;
      let finish: Awaited<ReturnType<typeof prepareWorkspaceEditorExit>> = null;
      try {
        finish = await prepareWorkspaceEditorExit(
          ownedBy(before, ownerId), !!ownerId && ownerId === before.activeWorkspaceId, current, controller.signal,
        );
        if (!finish || !current()) throw cancelled();
        const value = await rpc();
        if (!current()) throw cancelled();
        apply(value);
        finish(true);
        finish = null;
        const after = get();
        if (before.activeWorkspaceId !== after.activeWorkspaceId ||
            selectActiveWorkspace(before)?.rootPath !== selectActiveWorkspace(after)?.rootPath) publishActive(after);
        return value;
      } finally {
        finish?.(false);
        mutation = null;
      }
    }

    return {
      workspacesById: {},
      openedIds: [],
      recentWorkspaces: [],
      assistantWorkspaces: [],
      assistantDirectoryStatus: 'unloaded', assistantDirectoryError: null,
      activeWorkspaceId: null,
      loading: false,
      initialized: false,
      error: null,

      async hydrate(signal?: AbortSignal) {
        if (signal?.aborted || mutation) return;
        hydration?.abort();
        const controller = new AbortController();
        hydration = controller;
        const abort = () => controller.abort();
        signal?.addEventListener('abort', abort, { once: true });
        const current = () => !controller.signal.aborted;
        let finish: Awaited<ReturnType<typeof prepareWorkspaceEditorExit>> = null;
        set({ loading: true, error: null });
        try {
          const directoryRequest = ++directorySeq;
          const startup = await daemonSdk.workspace.initializeStartupState(controller.signal);
          let directoryError: string | null = null;
          const listedAssistants = startup.assistantWorkspaces ?? await daemonSdk.workspace.getAssistants(controller.signal).catch(error => {
            directoryError = error instanceof Error ? error.message : String(error);
            return undefined;
          });
          if (!current()) return;
          const before = get();
          const opened = startup.openedWorkspaces ?? [];
          const recent = startup.recentWorkspaces ?? [];
          const assistants = directoryRequest === directorySeq && listedAssistants ? listedAssistants : before.assistantWorkspaces;
          const workspacesById = indexWorkspaces(recent, assistants, opened);
          const openedIds = dedupeIds(opened.map(ws => ws.id));
          const activeWorkspaceId = startup.activeWorkspaceId ?? openedIds[0] ?? assistants[0]?.id ?? null;
          const liveIds = new Set([...openedIds, ...assistants.map(ws => ws.id), activeWorkspaceId]);
          const previousId = before.activeWorkspaceId;
          const moved = (id: string) => workspaceRootKey(before.workspacesById[id]?.rootPath ?? '') !==
            workspaceRootKey(workspacesById[id]?.rootPath ?? '');
          const leavingActive = previousId !== null && (previousId !== activeWorkspaceId || moved(previousId));
          const leaving = dedupeIds([...before.openedIds, ...before.assistantWorkspaces.map(ws => ws.id)])
            .filter(id => !liveIds.has(id) || moved(id));
          if (leavingActive) leaving.push(previousId);
          if (leaving.length) {
            const scopes = leaving.map(id => ownedBy(before, id));
            finish = await prepareWorkspaceEditorExit(
              file => scopes.some(scope => scope(file)), leavingActive, current, controller.signal,
            );
            if (!finish || !current()) return;
          }

          set({ workspacesById, openedIds, recentWorkspaces: recent, assistantWorkspaces: assistants,
            ...(directoryRequest === directorySeq && { assistantDirectoryStatus: directoryError ? 'error' : 'ready', assistantDirectoryError: directoryError }),
            activeWorkspaceId, loading: false, initialized: true, error: null });
          finish?.(true);
          finish = null;
          publishActive(get());
        } catch (error) {
          if (current()) set({ initialized: true, error: error instanceof Error ? error.message : String(error) });
        } finally {
          finish?.(false);
          signal?.removeEventListener('abort', abort);
          if (hydration === controller) {
            hydration = null;
            if (get().loading) set({ loading: false });
          }
        }
      },

      async refreshAssistantDirectory(signal) {
        if (signal?.aborted) return;
        const seq = ++directorySeq;
        set({ assistantDirectoryStatus: 'loading' });
        try {
          const assistants = await daemonSdk.workspace.getAssistants(signal);
          if (signal?.aborted || seq !== directorySeq) return;
          set(state => {
            const index = { ...state.workspacesById };
            const ids = new Set(assistants.map(ws => ws.id));
            for (const old of state.assistantWorkspaces) {
              if (!ids.has(old.id) && !state.openedIds.includes(old.id)) delete index[old.id];
            }
            for (const ws of assistants) {
              // A background identity update cannot rebind an open editor to a different root.
              const old = index[ws.id];
              if (!old || old.rootPath === ws.rootPath || !state.openedIds.includes(ws.id)) index[ws.id] = ws;
            }
            return { workspacesById: index, assistantWorkspaces: assistants,
              assistantDirectoryStatus: 'ready', assistantDirectoryError: null };
          });
        } catch (error) {
          if (!signal?.aborted && seq === directorySeq) set({ assistantDirectoryStatus: 'error',
            assistantDirectoryError: error instanceof Error ? error.message : String(error) });
        } finally {
          if (signal?.aborted && seq === directorySeq && get().assistantDirectoryStatus === 'loading') {
            set({ assistantDirectoryStatus: 'unloaded' });
          }
        }
      },

      async refreshRecent(signal?: AbortSignal) {
        try {
          const recent = await daemonSdk.workspace.getRecent(signal);
          if (signal?.aborted) return;
          set(state => ({
            recentWorkspaces: recent,
            workspacesById: {
              ...indexWorkspaces(recent),
              ...state.workspacesById,
            },
          }));
        } catch (error) {
          if (signal?.aborted) return;
          set({ error: error instanceof Error ? error.message : String(error) });
        }
      },

      async openWorkspace(rootPath: string) {
        if (mutation) throw cancelled();
        const trimmed = rootPath.trim();
        const active = selectActiveWorkspace(get());
        // A local folder must not alias a remote/assistant with the same path.
        if (active && (!active.kind || active.kind === 'project') &&
            workspaceRootKey(active.rootPath) === workspaceRootKey(trimmed)) return active;
        return change(get().activeWorkspaceId, () => daemonSdk.workspace.open(trimmed), opened => {
          set(state => ({
            workspacesById: { ...state.workspacesById, [opened.id]: opened },
            openedIds: dedupeIds([...state.openedIds, opened.id]),
            recentWorkspaces: [opened, ...state.recentWorkspaces.filter(item => item.id !== opened.id)].slice(0, 20),
            activeWorkspaceId: opened.id,
            error: null,
          }));
        });
      },

      async activateRegisteredRemote(workspace, assertCurrent) {
        if (workspace.kind !== 'remote' || !workspace.metadata?.connectionId) throw Error('未验证 SSH 工作区');
        await change(get().activeWorkspaceId, async () => {
          assertCurrent(); await daemonSdk.workspace.setActive(workspace.id); assertCurrent();
        }, () => {
          set(s => ({ workspacesById: {...s.workspacesById, [workspace.id]: workspace},
            openedIds: dedupeIds([...s.openedIds, workspace.id]), activeWorkspaceId: workspace.id, error: null }));
        });
      },

      async switchWorkspace(workspaceId: string) {
        if (mutation) throw cancelled();
        const target = get().workspacesById[workspaceId];
        if (!target) throw new Error('Workspace not found: ' + workspaceId);
        if (get().activeWorkspaceId === workspaceId) return;
        await change(get().activeWorkspaceId, () => get().openedIds.includes(workspaceId)
          ? daemonSdk.workspace.setActive(workspaceId).then(() => target)
          : daemonSdk.workspace.openById(workspaceId), opened => {
          set(state => ({
            workspacesById: { ...state.workspacesById, [opened.id]: opened },
            activeWorkspaceId: opened.id,
            openedIds: dedupeIds([...state.openedIds, opened.id]),
            error: null,
          }));
        });
      },

      async closeWorkspace(workspaceId: string) {
        await change(workspaceId, () => daemonSdk.workspace.close(workspaceId), () => {
          set(state => {
            const openedIds = state.openedIds.filter(id => id !== workspaceId);
            return {
              openedIds,
              activeWorkspaceId: state.activeWorkspaceId === workspaceId
                ? (openedIds[0] ?? null)
                : state.activeWorkspaceId,
            };
          });
        });
      },

      async createAssistantWorkspace(name: string, options?: Record<string, unknown>) {
        return change(get().activeWorkspaceId, async () => {
          const created = await daemonSdk.workspace.createAssistant(name, options);
          // create_assistant_workspace does not activate it when another project is current.
          // Creation already persisted/opened the assistant. If activation fails, keep it in
          // the picker for retry, and roll back only the departing editor's suspension.
          set(state => ({
            workspacesById: { ...state.workspacesById, [created.id]: created },
            openedIds: dedupeIds([...state.openedIds, created.id]),
            assistantWorkspaces: [created, ...state.assistantWorkspaces.filter(ws => ws.id !== created.id)],
            recentWorkspaces: [created, ...state.recentWorkspaces.filter(ws => ws.id !== created.id)],
          }));
          try {
            await daemonSdk.workspace.setActive(created.id);
          } catch (error) {
            throw new Error('助理工作区已创建，但切换失败：' + (error instanceof Error ? error.message : String(error)));
          }
          return created;
        }, created => {
          set({ activeWorkspaceId: created.id, error: null });
        });
      },

      async deleteAssistantWorkspace(workspaceId: string) {
        await change(workspaceId, () => daemonSdk.workspace.deleteAssistant(workspaceId), () => {
          set(state => {
            const assistantWorkspaces = state.assistantWorkspaces.filter(item => item.id !== workspaceId);
            const openedIds = state.openedIds.filter(id => id !== workspaceId);
            const workspacesById = { ...state.workspacesById };
            delete workspacesById[workspaceId];
            return {
              workspacesById, openedIds, assistantWorkspaces,
              recentWorkspaces: state.recentWorkspaces.filter(ws => ws.id !== workspaceId),
              activeWorkspaceId: state.activeWorkspaceId === workspaceId
                ? (openedIds[0] ?? null) : state.activeWorkspaceId,
            };
          });
        });
      },

      upsertWorkspaceLocal(workspace: WorkspaceInfo) {
        set(state => ({
          workspacesById: {
            ...state.workspacesById,
            [workspace.id]: workspace,
          },
          openedIds:
            workspace.kind === 'assistant'
              ? state.openedIds
              : dedupeIds([...state.openedIds, workspace.id]),
          assistantWorkspaces:
            workspace.kind === 'assistant'
              ? [
                  workspace,
                  ...state.assistantWorkspaces.filter(item => item.id !== workspace.id),
                ]
              : state.assistantWorkspaces,
        }));
      },

      reset() {
        directorySeq++;
        hydration?.abort();
        hydration = null;
        mutation?.abort();
        set({
          workspacesById: {},
          openedIds: [],
          recentWorkspaces: [],
          assistantWorkspaces: [],
          assistantDirectoryStatus: 'unloaded', assistantDirectoryError: null,
          activeWorkspaceId: null,
          loading: false,
          initialized: false,
          error: null,
        });
      },
    };
  }),
);

export function selectActiveWorkspace(state: WorkspaceStoreState): WorkspaceInfo | null {
  if (!state.activeWorkspaceId) return null;
  return state.workspacesById[state.activeWorkspaceId] ?? null;
}
