import type {
  WorktreeCommandError,
  WorktreeProjectLocator,
  WorktreeStatus,
  WorktreeSummary,
} from '@/infrastructure/api';
import { worktreeAPI } from '@/infrastructure/api';
import type { Session } from '@/flow_chat/types/flow-chat';
import {
  sessionProjectWorkspaceId,
  sessionProjectWorkspacePath,
} from '@/flow_chat/utils/sessionWorkspace';

/** Branch-safe slug mirror of the backend `sanitize_worktree_task_slug`. */
export function taskSlug(taskName: string): string | null {
  let slug = '';
  let previousWasSeparator = false;
  for (const character of taskName.trim()) {
    // eslint-disable-next-line no-control-regex -- the excluded range IS the ASCII complement
    const isWord = /[a-zA-Z0-9]|[^\u0000-\u007f]/u.test(character);
    if (isWord) {
      slug += character.toLowerCase();
      previousWasSeparator = false;
    } else if (slug && !previousWasSeparator) {
      slug += '-';
      previousWasSeparator = true;
    }
  }
  slug = slug.replace(/^-+|-+$/g, '');
  return slug ? slug : null;
}

export type WorktreeSnapshot =
  | { phase: 'loading' }
  | { phase: 'ready'; status: WorktreeStatus; worktrees: WorktreeSummary[] }
  | { phase: 'failed'; error: WorktreeCommandError | null };

export type WorktreeSwitcherEvent =
  | { kind: 'created'; worktree: WorktreeSummary }
  | { kind: 'removed'; worktreeId: string }
  | { kind: 'refreshed' };

type Listener = (event: WorktreeSwitcherEvent) => void;

/**
 * Self-contained worktree client for the workspace header. Owns the one
 * snapshot it displays plus create/remove/refresh against the project that
 * owns the workspace, so a host can drop it in without wiring anything else.
 */
export class WorktreeSwitcherStore {
  private snapshot: WorktreeSnapshot = { phase: 'loading' };
  private locator: WorktreeProjectLocator | null = null;
  private inFlightCreate = 0;
  private listeners = new Set<Listener>();
  private disposed = false;
  private unsubscribeChanged: (() => void) | null = null;

  constructor(project: WorktreeProjectLocator | null) {
    this.locator = project;
    if (project) {
      this.unsubscribeChanged = worktreeAPI.onChanged(() => {
        void this.refresh();
      });
    }
  }

  getSnapshot(): WorktreeSnapshot {
    return this.snapshot;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.unsubscribeChanged?.();
    this.unsubscribeChanged = null;
  }

  private emit(event: WorktreeSwitcherEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  private setSnapshot(snapshot: WorktreeSnapshot): void {
    this.snapshot = snapshot;
    this.emit({ kind: 'refreshed' });
  }

  async refresh(): Promise<void> {
    const project = this.locator;
    if (!project || this.disposed) return;
    try {
      const [status, worktrees] = await Promise.all([
        worktreeAPI.status(project),
        worktreeAPI.list(project).catch(() => [] as WorktreeSummary[]),
      ]);
      if (this.disposed) return;
      this.setSnapshot({ phase: 'ready', status, worktrees });
    } catch (error) {
      if (this.disposed) return;
      this.setSnapshot({ phase: 'failed', error: toCommandError(error) });
    }
  }

  isCreating(): boolean {
    return this.inFlightCreate > 0;
  }

  /**
   * Creates a task-scoped worktree named after `taskName` on an optional base
   * branch and re-reads the snapshot. The backend owns branch naming and
   * collision suffixes; the store only forwards the trimmed request.
   */
  async create(taskName: string, baseBranch?: string): Promise<WorktreeSummary> {
    const project = this.locator;
    if (!project) {
      throw new Error('No project workspace is bound to the worktree switcher');
    }
    this.inFlightCreate += 1;
    try {
      const result = await worktreeAPI.create({
        requestId: `worktree-switcher-${Date.now()}-${Math.random()}`,
        ...project,
        baseRef: baseBranch?.trim() || undefined,
        taskSlug: taskSlug(taskName) ?? undefined,
      });
      await this.refresh();
      this.emit({ kind: 'created', worktree: result.worktree });
      return result.worktree;
    } finally {
      this.inFlightCreate -= 1;
    }
  }

  /**
   * Safe delete: refuses dirty or unpublished worktree state unless
   * `force` is set, mirroring the backend removal vetoes.
   */
  async remove(worktreeId: string, force = false): Promise<void> {
    const project = this.locator;
    if (!project) {
      throw new Error('No project workspace is bound to the worktree switcher');
    }
    await worktreeAPI.remove(
      project,
      worktreeId,
      `worktree-switcher-remove-${Date.now()}-${Math.random()}`,
      force,
    );
    await this.refresh();
    this.emit({ kind: 'removed', worktreeId });
  }
}

export function toCommandError(error: unknown): WorktreeCommandError | null {
  return error instanceof Error ? (error as WorktreeCommandError) : null;
}

/** Locator for the project that owns a session's worktrees. */
export function sessionWorktreeLocator(
  session: Pick<Session, 'workspacePath' | 'projectWorkspacePath' | 'config'> | null,
): WorktreeProjectLocator | null {
  if (!session) return null;
  const projectWorkspacePath = sessionProjectWorkspacePath(session);
  if (!projectWorkspacePath) return null;
  const projectWorkspaceId = sessionProjectWorkspaceId(session);
  return projectWorkspaceId
    ? { projectWorkspaceId, projectWorkspacePath }
    : { projectWorkspacePath };
}
