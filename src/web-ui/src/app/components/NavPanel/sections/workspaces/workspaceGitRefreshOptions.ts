import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import type { GitBasicInfoOptions } from '@/tools/git/hooks/useGitState';

export const WORKSPACE_GIT_BASIC_INFO_SOURCE = 'workspace_item_git_basic_info';
const WORKSPACE_GIT_AUTO_REFRESH_SOURCES = ['workspace_git_initializer'];
export const WORKSPACE_GIT_PENDING_CANCEL_SOURCES = [
  WORKSPACE_GIT_BASIC_INFO_SOURCE,
  ...WORKSPACE_GIT_AUTO_REFRESH_SOURCES,
] as const;
export const WORKSPACE_GIT_PENDING_CANCEL_REASONS = ['mount', 'visibility'] as const;

export function getWorkspaceGitBasicInfoOptions(
  workspace: WorkspaceInfo,
  isActive: boolean
): GitBasicInfoOptions | undefined {
  // Assistant workspaces never render a git branch badge and frequently contain
  // massive untracked scratch folders (e.g. .tmp/, downloaded artifacts). Never
  // trigger passive git status/branch scans when clicking an assistant row.
  if (workspace.workspaceKind === WorkspaceKind.Assistant) {
    return {
      isActive: false,
      refreshOnMount: false,
      refreshOnActive: false,
      participateInWindowFocusRefresh: false,
      debugSource: WORKSPACE_GIT_BASIC_INFO_SOURCE,
      cancelPendingRefreshSources: WORKSPACE_GIT_AUTO_REFRESH_SOURCES,
    };
  }
  return {
    isActive,
    refreshOnMount: isActive,
    refreshOnActive: true,
    participateInWindowFocusRefresh: false,
    debugSource: WORKSPACE_GIT_BASIC_INFO_SOURCE,
    cancelPendingRefreshSources: WORKSPACE_GIT_AUTO_REFRESH_SOURCES,
  };
}

export function suppressWorkspaceGitRefreshOnMountDuringSessionTransition(
  options: GitBasicInfoOptions | undefined,
  transitionActive: boolean
): GitBasicInfoOptions | undefined {
  if (!options || !transitionActive) {
    return options;
  }

  return {
    ...options,
    refreshOnMount: false,
  };
}
