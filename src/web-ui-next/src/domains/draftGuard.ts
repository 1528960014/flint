import { create } from 'zustand';
import { domainEventBus } from './events/domainEventBus';
import type { OpenEditorFile } from './stores/engineeringSceneHelpers';

type EditorFiles = Record<string, OpenEditorFile>;
export type EditorScope = (file: Pick<OpenEditorFile, 'path' | 'workspaceId' | 'workspacePath'>) => boolean;
type FinishExit = (committed: boolean) => void;

// The editor binds its port on first load. No store-to-store imports, no Monaco
// dependency, and an app that has never opened the editor has no drafts.
export interface EditorDraftPort {
  files(): EditorFiles;
  save(path: string): Promise<boolean>;
  pendingWrite(path: string): Promise<boolean> | undefined;
  discard(paths: string[]): void;
  detach(scope: EditorScope, leavingActive: boolean): FinishExit | null;
}
let editor: EditorDraftPort | undefined;
// The editor may lazy-load after permission was granted, while the RPC is
// still pending. Give that first (empty) store the same suspension lease.
interface DeferredExit {
  scope: EditorScope;
  leavingActive: boolean;
  finish: FinishExit | null;
}
let deferredExit: DeferredExit | null = null;
export function bindEditorDrafts(port: EditorDraftPort): void {
  editor = port;
  if (deferredExit) deferredExit.finish = port.detach(deferredExit.scope, deferredExit.leavingActive);
}

interface Prompt {
  id: number;
  paths: string[];
  busy: boolean;
}
export const useDraftGuardPrompt = create<{ prompt: Prompt | null }>(() => ({ prompt: null }));

interface GuardRequest {
  id: number;
  scope: EditorScope | undefined;
  versions: Map<string, Pick<OpenEditorFile, 'instanceId' | 'revision'>>;
  resolve: (allowed: boolean) => void;
}
let sequence = 0;
let pending: GuardRequest | null = null;

const atRisk = (file: OpenEditorFile) => file.dirty || file.saving;
function targets(scope?: EditorScope) {
  return Object.values(editor?.files() ?? {}).filter(file => (!scope || scope(file)) && atRisk(file));
}

/** beforeunload must decide synchronously whether Electron may destroy this renderer. */
export function hasAtRiskEditorDrafts(): boolean {
  return targets().length > 0;
}

/** Exact paths (or all editor drafts). A second caller never inherits consent.
 * On true the scope is clean; use immediately before destruction, not before
 * an unrelated await. Discard restores the last successful disk snapshot.
 */
export function requestDraftGuard(paths?: string[]): Promise<boolean> {
  const selected = paths && new Set(paths);
  return guard(selected && (file => selected.has(file.path)));
}

function guard(scope?: EditorScope, signal?: AbortSignal): Promise<boolean> {
  if (pending || signal?.aborted) return Promise.resolve(false);
  const files = targets(scope);
  if (!files.length) return Promise.resolve(true);
  return new Promise(resolve => {
    const id = ++sequence;
    const abort = () => finish(req, false);
    const req: GuardRequest = {
      id, scope, versions: new Map(files.map(file => [file.path, file])),
      resolve: allowed => {
        signal?.removeEventListener('abort', abort);
        resolve(allowed);
      },
    };
    pending = req;
    signal?.addEventListener('abort', abort, { once: true });
    useDraftGuardPrompt.setState({ prompt: { id, paths: files.map(f => f.path), busy: false } });
  });
}

function stillConfirmed(req: GuardRequest): boolean {
  if (pending !== req) return false;
  const files = editor?.files();
  for (const [path, version] of req.versions) {
    const file = files?.[path];
    if (file?.instanceId !== version.instanceId || file.revision !== version.revision) return false;
  }
  // A previously clean (or newly opened) file may now be dirty.
  return targets(req.scope).every(file => req.versions.has(file.path));
}

function finish(req: GuardRequest, allowed: boolean): void {
  if (pending !== req) return;
  pending = null;
  useDraftGuardPrompt.setState({ prompt: null });
  req.resolve(allowed);
}

export async function answerDraftGuard(id: number, choice: 'cancel' | 'save' | 'discard'): Promise<void> {
  const req = pending;
  if (!req || req.id !== id || useDraftGuardPrompt.getState().prompt?.busy) return;
  if (choice === 'cancel') return finish(req, false);

  useDraftGuardPrompt.setState({ prompt: { id, paths: [...req.versions.keys()], busy: true } });
  let allowed = false;
  try {
    if (!editor || !stillConfirmed(req)) return;
    const paths = [...req.versions.keys()];
    if (choice === 'save') {
      const saved = await Promise.all(paths.map(path => editor!.save(path)));
      if (!saved.every(Boolean)) return;
    } else {
      // A write cannot be cancelled. Its outcome determines which baseline is
      // safe to restore. Never discard a later edit or a failed in-flight save.
      const settled = await Promise.all(paths.map(path => editor!.pendingWrite(path) ?? true));
      if (!settled.every(Boolean) || !stillConfirmed(req)) return;
      editor.discard(paths);
    }
    // Discard itself advances each edited buffer’s revision. It was validated
    // immediately before that synchronous mutation; do not reject our own edit.
    allowed = (choice === 'discard' || stillConfirmed(req)) && targets(req.scope).length === 0;
  } finally {
    if (!allowed && req === pending) {
      domainEventBus.emit('toast:push', {
        tone: 'warning',
        title: 'Drafts kept open',
        description: 'A file changed or could not be saved. Review it before leaving.',
      });
    }
    finish(req, allowed);
  }
}

/** Suspend and detach *clean* editor buffers immediately before a workspace
 * mutation. On a failed daemon operation restore the tabs instead of resetting
 * unrelated workspace, Git, or terminal state.
 */
export async function prepareWorkspaceEditorExit(
  scope: EditorScope,
  leavingActive: boolean,
  current: () => boolean,
  signal?: AbortSignal,
): Promise<FinishExit | null> {
  if (!await guard(scope, signal) || !current()) return null;
  if (editor) return editor.detach(scope, leavingActive);
  if (deferredExit) return null;
  const lease: DeferredExit = { scope, leavingActive, finish: null };
  deferredExit = lease;
  return committed => {
    if (deferredExit !== lease) return;
    deferredExit = null;
    lease.finish?.(committed);
  };
}
