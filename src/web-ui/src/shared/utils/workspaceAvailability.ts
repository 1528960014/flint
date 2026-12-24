import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';

export type WorkspaceInfoWithAvailability = WorkspaceInfo & {
  isAvailable?: boolean;
};

/**
 * Returns whether a local workspace's root directory is currently unavailable.
 * Remote workspaces are managed over SSH and are never marked locally unavailable.
 * When `isAvailable` is omitted (legacy host / older snapshot), defaults to available.
 */
export function isLocalWorkspaceUnavailable(
  workspace: WorkspaceInfo | null | undefined,
  unavailableWorkspaceIds?: ReadonlySet<string>,
): boolean {
  if (!workspace || workspace.workspaceKind === WorkspaceKind.Remote) {
    return false;
  }
  const explicit = (workspace as WorkspaceInfoWithAvailability).isAvailable;
  if (explicit === false) {
    return true;
  }
  if (explicit === true) {
    return false;
  }
  return Boolean(unavailableWorkspaceIds?.has(workspace.id));
}

export class UnavailableWorkspaceError extends Error {
  public readonly workspaceId: string;
  public readonly workspacePath: string;

  constructor(workspaceId: string, workspacePath: string, message: string) {
    super(message);
    this.name = 'UnavailableWorkspaceError';
    this.workspaceId = workspaceId;
    this.workspacePath = workspacePath;
  }
}
