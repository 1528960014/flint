import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { daemonSdk, type WorkspaceInfo } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';

export interface WorkspaceStoreState {
  workspacesById: Record<string, WorkspaceInfo>;
  openedIds: string[];
  recentWorkspaces: WorkspaceInfo[];
  assistantWorkspaces: WorkspaceInfo[];
  activeWorkspaceId: string | null;
  loading: boolean;
  initialized: boolean;
  error: string | null;
  hydrate: (signal?: AbortSignal) => Promise<void>;
  refreshRecent: (signal?: AbortSignal) => Promise<void>;
  openWorkspace: (rootPath: string) => Promise<WorkspaceInfo>;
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

let hydrateRequestSeq = 0;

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
  subscribeWithSelector((set, get) => ({
    workspacesById: {},
    openedIds: [],
    recentWorkspaces: [],
    assistantWorkspaces: [],
    activeWorkspaceId: null,
    loading: false,
    initialized: false,
    error: null,

    async hydrate(signal?: AbortSignal) {
      const requestId = ++hydrateRequestSeq;
      set({ loading: true, error: null });
      try {
        const [startupState, assistants] = await Promise.all([
          daemonSdk.workspace.initializeStartupState(signal),
          daemonSdk.workspace.getAssistants(signal).catch(() => [] as WorkspaceInfo[]),
        ]);

        if (signal?.aborted || requestId !== hydrateRequestSeq) return;

        const opened = startupState.openedWorkspaces ?? [];
        const recent = startupState.recentWorkspaces ?? [];
        const workspacesById = indexWorkspaces(recent, assistants, opened);
        const openedIds = dedupeIds(opened.map(ws => ws.id));
        const activeWorkspaceId =
          startupState.activeWorkspaceId ?? openedIds[0] ?? assistants[0]?.id ?? null;

        set({
          workspacesById,
          openedIds,
          recentWorkspaces: recent,
          assistantWorkspaces: assistants,
          activeWorkspaceId,
          loading: false,
          initialized: true,
          error: null,
        });

        const active = activeWorkspaceId ? workspacesById[activeWorkspaceId] : undefined;
        if (active) {
          domainEventBus.emit('workspace:activated', {
            workspaceId: active.id,
            rootPath: active.rootPath,
          });
        }
      } catch (error) {
        if (signal?.aborted || requestId !== hydrateRequestSeq) return;
        set({
          loading: false,
          initialized: true,
          error: error instanceof Error ? error.message : String(error),
        });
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
      const trimmed = rootPath.trim();
      set({ error: null });
      const opened = await daemonSdk.workspace.open(trimmed);
      set(state => ({
        workspacesById: {
          ...state.workspacesById,
          [opened.id]: opened,
        },
        openedIds: dedupeIds([opened.id, ...state.openedIds]),
        recentWorkspaces: [
          opened,
          ...state.recentWorkspaces.filter(item => item.id !== opened.id),
        ].slice(0, 20),
        activeWorkspaceId: opened.id,
      }));
      domainEventBus.emit('workspace:activated', {
        workspaceId: opened.id,
        rootPath: opened.rootPath,
      });
      return opened;
    },

    async switchWorkspace(workspaceId: string) {
      const target = get().workspacesById[workspaceId];
      if (!target) {
        throw new Error(`Workspace not found: ${workspaceId}`);
      }
      if (get().activeWorkspaceId === workspaceId) return;

      await daemonSdk.workspace.setActive(workspaceId);
      set(state => ({
        activeWorkspaceId: workspaceId,
        openedIds:
          target.kind === 'assistant'
            ? state.openedIds
            : dedupeIds([workspaceId, ...state.openedIds]),
        error: null,
      }));
      domainEventBus.emit('workspace:activated', {
        workspaceId: target.id,
        rootPath: target.rootPath,
      });
    },

    async closeWorkspace(workspaceId: string) {
      await daemonSdk.workspace.close(workspaceId);
      const prev = get();
      const nextOpenedIds = prev.openedIds.filter(id => id !== workspaceId);
      const nextActiveId =
        prev.activeWorkspaceId === workspaceId
          ? (nextOpenedIds[0] ?? prev.assistantWorkspaces[0]?.id ?? null)
          : prev.activeWorkspaceId;

      set({
        openedIds: nextOpenedIds,
        activeWorkspaceId: nextActiveId,
      });

      const nextActive = nextActiveId ? get().workspacesById[nextActiveId] : undefined;
      if (nextActive && nextActiveId !== prev.activeWorkspaceId) {
        domainEventBus.emit('workspace:activated', {
          workspaceId: nextActive.id,
          rootPath: nextActive.rootPath,
        });
      }
    },

    async createAssistantWorkspace(name: string, options?: Record<string, unknown>) {
      const created = await daemonSdk.workspace.createAssistant(name, options);
      set(state => ({
        workspacesById: {
          ...state.workspacesById,
          [created.id]: created,
        },
        assistantWorkspaces: [
          created,
          ...state.assistantWorkspaces.filter(item => item.id !== created.id),
        ],
        activeWorkspaceId: created.id,
      }));
      domainEventBus.emit('workspace:activated', {
        workspaceId: created.id,
        rootPath: created.rootPath,
      });
      return created;
    },

    async deleteAssistantWorkspace(workspaceId: string) {
      await daemonSdk.workspace.deleteAssistant(workspaceId);
      set(state => {
        const nextAssistant = state.assistantWorkspaces.filter(item => item.id !== workspaceId);
        const nextMap = { ...state.workspacesById };
        delete nextMap[workspaceId];
        const nextActive =
          state.activeWorkspaceId === workspaceId
            ? (state.openedIds[0] ?? nextAssistant[0]?.id ?? null)
            : state.activeWorkspaceId;
        return {
          workspacesById: nextMap,
          assistantWorkspaces: nextAssistant,
          activeWorkspaceId: nextActive,
        };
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
      hydrateRequestSeq += 1;
      set({
        workspacesById: {},
        openedIds: [],
        recentWorkspaces: [],
        assistantWorkspaces: [],
        activeWorkspaceId: null,
        loading: false,
        initialized: false,
        error: null,
      });
    },
  })),
);

export function selectActiveWorkspace(state: WorkspaceStoreState): WorkspaceInfo | null {
  if (!state.activeWorkspaceId) return null;
  return state.workspacesById[state.activeWorkspaceId] ?? null;
}
