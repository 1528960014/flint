import { useLayoutEffect, useRef, type RefObject } from 'react';
import { physicalDropClientPoint, registerDesktopFileDropTarget } from '@/infrastructure/files/desktopFileDropTarget';
import { createLogger } from '@/shared/utils/logger';
import type { WorkspaceInfo } from '@/shared/types';
import {
  resolveWorkspaceDropDirectory,
  uploadLocalPathsToWorkspaceDirectory,
  type TransferProgressState,
  type WorkspaceTransferResult,
} from '@/tools/file-system/services/workspaceFileTransfer';

const log = createLogger('useWorkspaceFileDrop');

const DROP_DEDUPE_MS = 500;

export interface UseWorkspaceFileDropOptions {
  workspace: WorkspaceInfo | null;
  workspacePath?: string;
  panelRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  onProgress: (state: TransferProgressState | null, transferId: string) => void;
  onDragOver?: (overPanel: boolean) => void;
  /** `result` lists items that were not transferred so they can be reported. */
  onComplete: (targetDirectory: string, transferId: string, result: WorkspaceTransferResult) => void;
  onError: (error: unknown, transferId: string) => void;
}

export function useWorkspaceFileDrop({
  workspace: currentWorkspace,
  workspacePath,
  panelRef,
  enabled = true,
  onProgress,
  onDragOver,
  onComplete,
  onError,
}: UseWorkspaceFileDropOptions): void {
  const dropProcessingRef = useRef(false);
  const lastDropSignatureRef = useRef<{ signature: string; at: number } | null>(null);

  useLayoutEffect(() => {
    if (
      typeof window === 'undefined'
      || (!('__TAURI__' in window) && !('__FLINT_DESKTOP_HOST__' in window))
      || !workspacePath
      || !enabled
    ) {
      return;
    }

    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let entered: { panel: HTMLElement; paths: string[] } | null = null;
    let dragSession = 0;
    let latestEvent = 0;
    const dropTarget = registerDesktopFileDropTarget(() => panelRef.current);

    const setup = async () => {
      try {
        const { subscribeDesktopFileDrop } = await import('@/infrastructure/desktop-host');

        if (cancelled) {
          return;
        }

        const subscription = await subscribeDesktopFileDrop(async (payload, getScaleFactor) => {
          if (cancelled) {
            return;
          }

          const panel = panelRef.current;
          if (payload.type === 'enter' || payload.type === 'leave' || !panel) {
            dragSession++;
            entered = panel && payload.type === 'enter' ? { panel, paths: [...payload.paths] } : null;
            if (payload.type === 'leave' || !panel) onDragOver?.(false);
            return;
          }

          const session = dragSession;
          const event = ++latestEvent;
          // Consume enter paths on release, even if this panel rejects the drop.
          const fallback = entered?.panel === panel ? entered.paths : [];
          const paths = payload.type === 'drop' && payload.paths.length ? payload.paths : fallback;
          if (payload.type === 'drop') entered = null;

          const point = payload.clientPosition
            ?? physicalDropClientPoint(payload.position, await getScaleFactor());
          if (cancelled || dragSession !== session) return;
          // A newer hover supersedes a pending hover, but not a release.
          if (payload.type === 'over' && event !== latestEvent) return;
          const targetDir = resolveWorkspaceDropDirectory(
            dropTarget.hitAt(panel, point), workspacePath, panel,
          );
          if (event === latestEvent) onDragOver?.(payload.type === 'over' && targetDir !== null);
          if (payload.type === 'over') return;

          if (targetDir === null || dropProcessingRef.current) return;
          if (paths.length === 0) {
            log.warn('Ignoring file drop with empty paths');
            return;
          }

          const signature = JSON.stringify([targetDir, paths]);
          const now = Date.now();
          const lastDrop = lastDropSignatureRef.current;
          if (lastDrop && lastDrop.signature === signature && now - lastDrop.at < DROP_DEDUPE_MS) {
            return;
          }
          lastDropSignatureRef.current = { signature, at: now };

          dropProcessingRef.current = true;
          // One id per drop session: it keys the progress card and reaches the
          // backend, so the card's stop action cancels this upload instead of
          // sending an id no transfer ever registered.
          const transferId = crypto.randomUUID();
          try {
            const result = await uploadLocalPathsToWorkspaceDirectory(
              paths,
              targetDir,
              currentWorkspace,
              (state) => onProgress(state, transferId),
              undefined,
              transferId
            );
            onComplete(targetDir, transferId, result);
          } catch (error) {
            log.error('Failed to upload dropped files', error);
            onError(error, transferId);
          } finally {
            dropProcessingRef.current = false;
          }
        });
        unlisten = subscription.unlisten;
        if (cancelled) {
          unlisten();
        }
      } catch (error) {
        dropTarget.unregister();
        log.warn('File drag-drop listener not available', error);
      }
    };

    void setup();

    return () => {
      cancelled = true;
      unlisten?.();
      dropTarget.unregister();
      onDragOver?.(false);
    };
  }, [
    workspacePath,
    enabled,
    currentWorkspace,
    panelRef,
    onProgress,
    onDragOver,
    onComplete,
    onError,
  ]);
}
