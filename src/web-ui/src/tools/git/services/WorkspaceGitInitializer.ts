/**
 * Workspace Git initializer
 * 
 * Responsibilities:
 * - Monitor workspace open/close/switch events
 * - Auto-refresh/cleanup Git state
 * - Keep Git state synced with workspace changes
 */

import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { gitStateManager } from '../state/GitStateManager';
import { gitRepositoryUntrustedPath } from '@/infrastructure/api/errors/TauriCommandError';
import { WorkspaceKind } from '@/shared/types/global-state';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('WorkspaceGitInitializer');

type WorkspaceKindHint = { workspaceKind?: string } | undefined;

class WorkspaceGitInitializer {
  private static instance: WorkspaceGitInitializer | null = null;
  private removeListener: (() => void) | null = null;
  private currentWorkspaceId: string | null = null;

  private constructor() {}

  static getInstance(): WorkspaceGitInitializer {
    if (!this.instance) {
      this.instance = new WorkspaceGitInitializer();
    }
    return this.instance;
  }

  private isAssistantWorkspace(workspaceId: string, workspace?: WorkspaceKindHint): boolean {
    if (workspace?.workspaceKind !== undefined) {
      return workspace.workspaceKind === WorkspaceKind.Assistant;
    }
    const state = workspaceManager.getState();
    const candidate = state.openedWorkspaces?.get?.(workspaceId)
      ?? (state.currentWorkspace?.id === workspaceId ? state.currentWorkspace : undefined);
    return candidate?.workspaceKind === WorkspaceKind.Assistant;
  }

  start(): void {
    if (this.removeListener) {
      return;
    }

    this.removeListener = workspaceManager.addEventListener(async (event) => {
      switch (event.type) {
        case 'workspace:opened':
          await this.handleWorkspaceOpened(event.workspace.id, event.workspace);
          break;

        case 'workspace:closed':
          await this.handleWorkspaceClosed(event.workspaceId);
          break;

        case 'workspace:switched':
          await this.handleWorkspaceSwitched(event.workspace.id, event.workspace);
          break;
      }
    });

    const currentState = workspaceManager.getState();
    if (currentState.currentWorkspace) {
      this.handleWorkspaceOpened(currentState.currentWorkspace.id, currentState.currentWorkspace);
    }
  }

  stop(): void {
    if (this.removeListener) {
      this.removeListener();
      this.removeListener = null;
    }
  }

  private async activateWorkspace(
    workspaceId: string,
    workspace: WorkspaceKindHint,
    context: 'opened' | 'switched',
  ): Promise<void> {
    try {
      // 无论经由 opened 还是 switched 变更活动工作区，都先清理旧活动工作区的 Git 缓存
      if (this.currentWorkspaceId && this.currentWorkspaceId !== workspaceId) {
        gitStateManager.invalidateCache({ workspaceId: this.currentWorkspaceId }, ['basic', 'status', 'detailed']);
      }
      this.currentWorkspaceId = workspaceId;
      // 助理工作区仅承载记忆快照与配置，不是用户代码仓库，跳过自动 Git 初始化
      if (this.isAssistantWorkspace(workspaceId, workspace)) {
        log.debug(
          context === 'switched'
            ? 'Skipping Git initialization for switched assistant workspace'
            : 'Skipping Git initialization for assistant workspace',
          { workspaceId },
        );
        return;
      }
      await gitStateManager.refresh({ workspaceId }, {
        layers: ['basic'],
        reason: 'mount',
        force: true,
        source: 'workspace_git_initializer',
      });
    } catch (error) {
      if (gitRepositoryUntrustedPath(error) !== undefined) {
        // GitStateManager 已将未信任仓库降级并记录状态提示，避免重复红字刷屏
        log.debug(
          context === 'switched'
            ? 'Skipped Git initialization for switched untrusted repository'
            : 'Skipped Git initialization for untrusted repository',
          { workspaceId },
        );
        return;
      }
      log.error(
        context === 'switched'
          ? 'Failed to initialize Git state for switched workspace'
          : 'Failed to initialize Git state',
        { workspaceId, error },
      );
    }
  }

  private async handleWorkspaceOpened(workspaceId: string, workspace?: WorkspaceKindHint): Promise<void> {
    // 后台非活动工作区的 workspace:opened 不得覆盖 currentWorkspaceId，也不得清空当前活动项目缓存
    const activeWorkspace = workspaceManager.getState().currentWorkspace;
    if (activeWorkspace && activeWorkspace.id !== workspaceId) {
      log.debug('Ignoring background workspace open for Git initialization', {
        openedWorkspaceId: workspaceId,
        activeWorkspaceId: activeWorkspace.id,
      });
      return;
    }
    await this.activateWorkspace(workspaceId, workspace, 'opened');
  }

  private async handleWorkspaceClosed(workspaceId: string): Promise<void> {
    try {
      if (this.currentWorkspaceId && this.currentWorkspaceId === workspaceId) {
        gitStateManager.invalidateCache({ workspaceId: this.currentWorkspaceId }, ['basic', 'status', 'detailed']);
        this.currentWorkspaceId = null;
      }
    } catch (error) {
      log.error('Failed to cleanup Git state', { workspaceId, error });
    }
  }

  private async handleWorkspaceSwitched(workspaceId: string, workspace?: WorkspaceKindHint): Promise<void> {
    await this.activateWorkspace(workspaceId, workspace, 'switched');
  }
}

export const workspaceGitInitializer = WorkspaceGitInitializer.getInstance();
