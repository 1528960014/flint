import React, { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { workspaceManager, type WorkspaceSection } from '../services/business/workspaceManager';
import { WorkspaceInfo, WorkspaceKind } from '../../shared/types';
import { createLogger } from '@/shared/utils/logger';
import { startupTrace } from '@/shared/utils/startupTrace';
import { elapsedMs, nowMs } from '@/shared/utils/timing';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { getActiveSurfaceScope, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import {
  WorkspaceContext,
  type WorkspaceContextValue,
  getWorkspaceDisplayName,
} from './WorkspaceContext';

const log = createLogger('WorkspaceProvider');

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }
  return true;
}

function attachAvailability<T extends WorkspaceInfo>(
  workspace: T,
  unavailableIds: ReadonlySet<string>,
): T {
  if (workspace.workspaceKind === WorkspaceKind.Remote || !unavailableIds.has(workspace.id)) {
    return workspace;
  }
  return { ...workspace, isAvailable: false };
}

interface WorkspaceProviderProps {
  children: ReactNode;
}

export const WorkspaceProvider: React.FC<WorkspaceProviderProps> = ({ children }) => {
  const [state, setState] = useState<WorkspaceContextValue>(() => {
    try {
      const initialState = workspaceManager.getState();
      const activeWorkspace = initialState.currentWorkspace;
      const openedWorkspacesList = Array.from(initialState.openedWorkspaces.values());

      return {
        ...initialState,
        activeWorkspace,
        openedWorkspacesList,
        allAssistantWorkspacesList: initialState.assistantWorkspaces ?? openedWorkspacesList.filter(
          workspace => workspace.workspaceKind === WorkspaceKind.Assistant
        ),
        normalWorkspacesList: openedWorkspacesList.filter(
          (workspace) => workspace.workspaceKind !== WorkspaceKind.Assistant
        ),
        assistantWorkspacesList: openedWorkspacesList.filter(
          (workspace) => workspace.workspaceKind === WorkspaceKind.Assistant
        ),
        openWorkspace: async (path: string) => workspaceManager.openWorkspace(path),
        createAssistantWorkspace: async (request) => workspaceManager.createAssistantWorkspace(request),
        setPrimaryAssistantWorkspace: async (workspaceId: string) =>
          workspaceManager.setPrimaryAssistantWorkspace(workspaceId),
        closeWorkspace: async () => workspaceManager.closeWorkspace(),
        closeWorkspaceById: async (workspaceId: string) => workspaceManager.closeWorkspaceById(workspaceId),
        deleteAssistantWorkspace: async (workspaceId: string) =>
          workspaceManager.deleteAssistantWorkspace(workspaceId),
        resetAssistantWorkspace: async (workspaceId: string) =>
          workspaceManager.resetAssistantWorkspace(workspaceId),
        switchWorkspace: async (workspace: WorkspaceInfo) => workspaceManager.switchWorkspace(workspace),
        setActiveWorkspace: async (workspaceId: string) => workspaceManager.setActiveWorkspace(workspaceId),
        reorderOpenedWorkspacesInSection: async (
          section: WorkspaceSection,
          sourceWorkspaceId: string,
          targetWorkspaceId: string,
          position: 'before' | 'after'
        ) =>
          workspaceManager.reorderOpenedWorkspacesInSection(
            section,
            sourceWorkspaceId,
            targetWorkspaceId,
            position
          ),
        updateWorkspaceRelatedPaths: async (
          workspaceId: string,
          relatedPaths: WorkspaceInfo['relatedPaths']
        ) => workspaceManager.updateWorkspaceRelatedPaths(workspaceId, relatedPaths),
        renameWorkspace: async (workspaceId: string, name: string) =>
          workspaceManager.renameWorkspace(workspaceId, name),
        updateWorkspaceInfo: async (workspaceId, updates) =>
          workspaceManager.updateWorkspaceInfo(workspaceId, updates),
        scanWorkspaceInfo: async () => workspaceManager.scanWorkspaceInfo(),
        refreshRecentWorkspaces: async () => workspaceManager.refreshRecentWorkspaces(),
        removeWorkspaceFromRecent: async (workspaceId: string) =>
          workspaceManager.removeWorkspaceFromRecent(workspaceId),
        hasWorkspace: !!activeWorkspace,
        workspaceName: getWorkspaceDisplayName(activeWorkspace),
        workspacePath: activeWorkspace?.rootPath || '',
      };
    } catch (error) {
      log.warn('WorkspaceManager not initialized, using default state', error);
      return {
        currentWorkspace: null,
        openedWorkspaces: new Map(),
        assistantWorkspaces: null,
        activeWorkspaceId: null,
        lastUsedWorkspaceId: null,
        recentWorkspaces: [],
        primaryAssistantWorkspaceId: null,
        loading: false,
        error: null,
        activeWorkspace: null,
        openedWorkspacesList: [],
        normalWorkspacesList: [],
        assistantWorkspacesList: [],
        allAssistantWorkspacesList: [],
        openWorkspace: async (path: string) => workspaceManager.openWorkspace(path),
        createAssistantWorkspace: async (request) => workspaceManager.createAssistantWorkspace(request),
        setPrimaryAssistantWorkspace: async (workspaceId: string) =>
          workspaceManager.setPrimaryAssistantWorkspace(workspaceId),
        closeWorkspace: async () => workspaceManager.closeWorkspace(),
        closeWorkspaceById: async (workspaceId: string) => workspaceManager.closeWorkspaceById(workspaceId),
        deleteAssistantWorkspace: async (workspaceId: string) =>
          workspaceManager.deleteAssistantWorkspace(workspaceId),
        resetAssistantWorkspace: async (workspaceId: string) =>
          workspaceManager.resetAssistantWorkspace(workspaceId),
        switchWorkspace: async (workspace: WorkspaceInfo) => workspaceManager.switchWorkspace(workspace),
        setActiveWorkspace: async (workspaceId: string) => workspaceManager.setActiveWorkspace(workspaceId),
        reorderOpenedWorkspacesInSection: async (
          section: WorkspaceSection,
          sourceWorkspaceId: string,
          targetWorkspaceId: string,
          position: 'before' | 'after'
        ) =>
          workspaceManager.reorderOpenedWorkspacesInSection(
            section,
            sourceWorkspaceId,
            targetWorkspaceId,
            position
          ),
        updateWorkspaceRelatedPaths: async (
          workspaceId: string,
          relatedPaths: WorkspaceInfo['relatedPaths']
        ) => workspaceManager.updateWorkspaceRelatedPaths(workspaceId, relatedPaths),
        renameWorkspace: async (workspaceId: string, name: string) =>
          workspaceManager.renameWorkspace(workspaceId, name),
        updateWorkspaceInfo: async (workspaceId, updates) =>
          workspaceManager.updateWorkspaceInfo(workspaceId, updates),
        scanWorkspaceInfo: async () => workspaceManager.scanWorkspaceInfo(),
        refreshRecentWorkspaces: async () => workspaceManager.refreshRecentWorkspaces(),
        removeWorkspaceFromRecent: async (workspaceId: string) =>
          workspaceManager.removeWorkspaceFromRecent(workspaceId),
        hasWorkspace: false,
        workspaceName: '',
        workspacePath: '',
      };
    }
  });

  const isInitializedRef = useRef(false);
  const [unavailableWorkspaceIds, setUnavailableWorkspaceIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const availabilityRefreshInFlightRef = useRef(false);

  const refreshWorkspaceAvailability = useCallback(async (): Promise<void> => {
    if (availabilityRefreshInFlightRef.current) {
      return;
    }
    availabilityRefreshInFlightRef.current = true;
    const scope = getActiveSurfaceScope();
    try {
      const records = await api.invoke<Array<{ id?: string; workspaceKind?: string; isAvailable?: boolean }>>(
        'get_opened_workspaces',
      );
      if (!scope.isCurrent() || !Array.isArray(records)) {
        return;
      }
      const nextUnavailable = new Set<string>();
      for (const record of records) {
        if (
          typeof record?.id === 'string'
          && record.workspaceKind?.toLowerCase() !== 'remote'
          && record.isAvailable === false
        ) {
          nextUnavailable.add(record.id);
        }
      }
      setUnavailableWorkspaceIds((prev) => (sameStringSet(prev, nextUnavailable) ? prev : nextUnavailable));
    } catch {
      // Availability probe is best-effort; preserve last known availability on transient errors.
    } finally {
      availabilityRefreshInFlightRef.current = false;
    }
  }, []);

  const openedIdsSignature = Array.from(state.openedWorkspaces.keys()).join('\u0000');

  useEffect(() => {
    if (state.loading) {
      return;
    }
    void refreshWorkspaceAvailability();
  }, [state.loading, openedIdsSignature, refreshWorkspaceAvailability]);

  useEffect(() => {
    const handleFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') {
        return;
      }
      void refreshWorkspaceAvailability();
    };
    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);
    return () => {
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
    };
  }, [refreshWorkspaceAvailability]);

  useEffect(() => {
    startupTrace.markPhase('workspace_context_state_committed', {
      loading: state.loading,
      openedCount: state.openedWorkspacesList.length,
      hasActiveWorkspace: state.activeWorkspace !== null,
    });
  }, [state.activeWorkspace, state.loading, state.openedWorkspacesList.length]);

  useEffect(() => {
    const removeListener = workspaceManager.addEventListener(() => {
      setState((prev) => {
        const nextState = workspaceManager.getState();
        const activeWorkspace = nextState.currentWorkspace;
        const openedWorkspacesList = Array.from(nextState.openedWorkspaces.values());

        return {
          ...prev,
          ...nextState,
          activeWorkspace,
          openedWorkspacesList,
          normalWorkspacesList: openedWorkspacesList.filter(
            (workspace) => workspace.workspaceKind !== WorkspaceKind.Assistant
          ),
          assistantWorkspacesList: openedWorkspacesList.filter(
            (workspace) => workspace.workspaceKind === WorkspaceKind.Assistant
          ),
          hasWorkspace: !!activeWorkspace,
          workspaceName: getWorkspaceDisplayName(activeWorkspace),
          workspacePath: activeWorkspace?.rootPath || '',
        };
      });
    });

    return () => {
      removeListener();
    };
  }, []);

  useEffect(() => {
    const initializeWorkspace = async () => {
      if (isInitializedRef.current) {
        return;
      }

      const providerStartedAt = nowMs();
      startupTrace.markPhase('workspace_provider_initialize_start');

      try {
        isInitializedRef.current = true;
        setState((prev) => ({ ...prev, loading: true }));
        await workspaceManager.initialize();
        startupTrace.markPhase('workspace_provider_manager_initialize_end', {
          durationMs: elapsedMs(providerStartedAt),
        });
        const nextState = workspaceManager.getState();
        const activeWorkspace = nextState.currentWorkspace;
        const openedWorkspacesList = Array.from(nextState.openedWorkspaces.values());

        setState((prev) => ({
          ...prev,
          ...nextState,
          activeWorkspace,
          openedWorkspacesList,
          normalWorkspacesList: openedWorkspacesList.filter(
            (workspace) => workspace.workspaceKind !== WorkspaceKind.Assistant
          ),
          assistantWorkspacesList: openedWorkspacesList.filter(
            (workspace) => workspace.workspaceKind === WorkspaceKind.Assistant
          ),
          hasWorkspace: !!activeWorkspace,
          workspaceName: getWorkspaceDisplayName(activeWorkspace),
          workspacePath: activeWorkspace?.rootPath || '',
        }));
        startupTrace.markPhase('workspace_provider_initialize_end', {
          durationMs: elapsedMs(providerStartedAt),
          openedCount: openedWorkspacesList.length,
          hasActiveWorkspace: activeWorkspace !== null,
        });
      } catch (error) {
        // A newer device surface superseded this initialization. The surface
        // that replaced it runs its own, and its events drive this state, so
        // rendering an error here would report a failure the user never had.
        if (isSurfaceChangedError(error)) {
          isInitializedRef.current = false;
          return;
        }
        startupTrace.markPhase('workspace_provider_initialize_failed', {
          durationMs: elapsedMs(providerStartedAt),
        });
        log.error('Failed to initialize workspace state', error);
        isInitializedRef.current = false;
        setState((prev) => ({ ...prev, loading: false, error: String(error) }));
      }
    };

    void initializeWorkspace();
  }, []);

  const openWorkspace = useCallback(async (path: string): Promise<WorkspaceInfo> => {
    return await workspaceManager.openWorkspace(path);
  }, []);

  const createAssistantWorkspace = useCallback(async (
    request?: import('@/infrastructure/api/service-api/GlobalAPI').CreateAssistantWorkspaceRequest,
  ): Promise<WorkspaceInfo> => {
    return await workspaceManager.createAssistantWorkspace(request);
  }, []);

  const setPrimaryAssistantWorkspace = useCallback(
    async (workspaceId: string): Promise<WorkspaceInfo> => {
      return await workspaceManager.setPrimaryAssistantWorkspace(workspaceId);
    },
    []
  );

  const closeWorkspace = useCallback(async (): Promise<void> => {
    return await workspaceManager.closeWorkspace();
  }, []);

  const closeWorkspaceById = useCallback(async (workspaceId: string): Promise<void> => {
    return await workspaceManager.closeWorkspaceById(workspaceId);
  }, []);

  const deleteAssistantWorkspace = useCallback(async (workspaceId: string): Promise<void> => {
    return await workspaceManager.deleteAssistantWorkspace(workspaceId);
  }, []);

  const resetAssistantWorkspace = useCallback(async (workspaceId: string): Promise<WorkspaceInfo> => {
    return await workspaceManager.resetAssistantWorkspace(workspaceId);
  }, []);

  const switchWorkspace = useCallback(async (workspace: WorkspaceInfo): Promise<WorkspaceInfo> => {
    return await workspaceManager.switchWorkspace(workspace);
  }, []);

  const setActiveWorkspace = useCallback(async (workspaceId: string): Promise<WorkspaceInfo> => {
    return await workspaceManager.setActiveWorkspace(workspaceId);
  }, []);

  const reorderOpenedWorkspacesInSection = useCallback(async (
    section: WorkspaceSection,
    sourceWorkspaceId: string,
    targetWorkspaceId: string,
    position: 'before' | 'after'
  ): Promise<void> => {
    return await workspaceManager.reorderOpenedWorkspacesInSection(
      section,
      sourceWorkspaceId,
      targetWorkspaceId,
      position
    );
  }, []);

  const scanWorkspaceInfo = useCallback(async (): Promise<WorkspaceInfo | null> => {
    return await workspaceManager.scanWorkspaceInfo();
  }, []);

  const updateWorkspaceInfo = useCallback(async (
    workspaceId: string,
    updates: {
      name?: string;
      description?: string | null;
      tags?: string[];
      relatedPaths?: WorkspaceInfo['relatedPaths'];
      harnessType?: string;
      harnessModelId?: string;
      harnessProfileDir?: string;
    }
  ): Promise<WorkspaceInfo> => {
    return await workspaceManager.updateWorkspaceInfo(workspaceId, updates);
  }, []);

  const updateWorkspaceRelatedPaths = useCallback(async (
    workspaceId: string,
    relatedPaths: WorkspaceInfo['relatedPaths']
  ): Promise<WorkspaceInfo> => {
    return await workspaceManager.updateWorkspaceRelatedPaths(workspaceId, relatedPaths);
  }, []);

  const renameWorkspace = useCallback(async (
    workspaceId: string,
    name: string
  ): Promise<WorkspaceInfo> => {
    return await workspaceManager.renameWorkspace(workspaceId, name);
  }, []);

  const refreshRecentWorkspaces = useCallback(async (): Promise<void> => {
    return await workspaceManager.refreshRecentWorkspaces();
  }, []);

  const removeWorkspaceFromRecent = useCallback(async (workspaceId: string): Promise<void> => {
    return await workspaceManager.removeWorkspaceFromRecent(workspaceId);
  }, []);

  const openedWorkspacesList = useMemo(
    () => Array.from(state.openedWorkspaces.values()).map((workspace) =>
      attachAvailability(workspace, unavailableWorkspaceIds),
    ),
    [state.openedWorkspaces, unavailableWorkspaceIds],
  );

  const recentWorkspaces = useMemo(
    () => state.recentWorkspaces.map((workspace) =>
      attachAvailability(workspace, unavailableWorkspaceIds),
    ),
    [state.recentWorkspaces, unavailableWorkspaceIds],
  );

  const allAssistantWorkspacesList = useMemo(
    () => (state.assistantWorkspaces ?? openedWorkspacesList.filter(
      workspace => workspace.workspaceKind === WorkspaceKind.Assistant
    )).map((workspace) => attachAvailability(workspace, unavailableWorkspaceIds)),
    [state.assistantWorkspaces, openedWorkspacesList, unavailableWorkspaceIds],
  );

  const normalWorkspacesList = useMemo(
    () => openedWorkspacesList.filter(
      (workspace) => workspace.workspaceKind !== WorkspaceKind.Assistant
    ),
    [openedWorkspacesList],
  );

  const assistantWorkspacesList = useMemo(
    () => openedWorkspacesList.filter(
      (workspace) => workspace.workspaceKind === WorkspaceKind.Assistant
    ),
    [openedWorkspacesList],
  );

  const activeWorkspace = useMemo(
    () => (state.currentWorkspace
      ? attachAvailability(state.currentWorkspace, unavailableWorkspaceIds)
      : null),
    [state.currentWorkspace, unavailableWorkspaceIds],
  );

  const contextValue = useMemo<WorkspaceContextValue>(() => ({
    ...state,
    recentWorkspaces,
    activeWorkspace,
    openedWorkspacesList,
    allAssistantWorkspacesList,
    normalWorkspacesList,
    assistantWorkspacesList,
    openWorkspace,
    createAssistantWorkspace,
    setPrimaryAssistantWorkspace,
    closeWorkspace,
    closeWorkspaceById,
    deleteAssistantWorkspace,
    resetAssistantWorkspace,
    switchWorkspace,
    setActiveWorkspace,
    reorderOpenedWorkspacesInSection,
    updateWorkspaceInfo,
    updateWorkspaceRelatedPaths,
    renameWorkspace,
    scanWorkspaceInfo,
    refreshRecentWorkspaces,
    removeWorkspaceFromRecent,
    unavailableWorkspaceIds,
    refreshWorkspaceAvailability,
    hasWorkspace: !!activeWorkspace,
    workspaceName: getWorkspaceDisplayName(activeWorkspace),
    workspacePath: activeWorkspace?.rootPath || '',
  }), [
    state,
    recentWorkspaces,
    activeWorkspace,
    openedWorkspacesList,
    allAssistantWorkspacesList,
    normalWorkspacesList,
    assistantWorkspacesList,
    unavailableWorkspaceIds,
    refreshWorkspaceAvailability,
    openWorkspace,
    createAssistantWorkspace,
    setPrimaryAssistantWorkspace,
    closeWorkspace,
    closeWorkspaceById,
    deleteAssistantWorkspace,
    resetAssistantWorkspace,
    switchWorkspace,
    setActiveWorkspace,
    reorderOpenedWorkspacesInSection,
    updateWorkspaceInfo,
    updateWorkspaceRelatedPaths,
    renameWorkspace,
    scanWorkspaceInfo,
    refreshRecentWorkspaces,
    removeWorkspaceFromRecent,
  ]);

  return <WorkspaceContext.Provider value={contextValue}>{children}</WorkspaceContext.Provider>;
};
