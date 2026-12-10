import { useLayoutEffect, useRef, type RefObject } from 'react';
import { isDesktopHostRuntime, type DesktopFileDropPayload } from '@/infrastructure/desktop-host';
import { createLogger } from '@/shared/utils/logger';
import { physicalDropClientPoint, registerDesktopFileDropTarget } from './desktopFileDropTarget';

const log = createLogger('useLocalFileDrop');
const DROP_DEDUPE_MS = 500;

export interface LocalFileDropControllerOptions {
  getTarget: () => HTMLElement | null;
  getScaleFactor: () => Promise<number>;
  isEnabled: () => boolean;
  onDragOver?: (isOver: boolean) => void;
  onDropPaths: (paths: string[]) => void | Promise<void>;
  now?: () => number;
}

export interface LocalFileDropController {
  handle(payload: DesktopFileDropPayload): Promise<void>;
  dispose(): void;
}

export function createLocalFileDropController(
  options: LocalFileDropControllerOptions,
): LocalFileDropController {
  const readTarget = () => options.isEnabled() ? options.getTarget() : null;
  const dropTarget = registerDesktopFileDropTarget(readTarget, { acceptsBrowserFiles: true });
  let entered: { target: HTMLElement; paths: string[] } | null = null;
  let disposed = false;
  let dragSession = 0;
  let hoverGeneration = 0;
  let lastDrop: { signature: string; at: number } | null = null;

  const clear = () => {
    entered = null;
    options.onDragOver?.(false);
  };

  return {
    async handle(payload) {
      if (disposed) return;
      const generation = ++hoverGeneration;
      const target = readTarget();
      if (payload.type === 'leave' || !target) {
        dragSession++;
        clear();
        return;
      }
      if (payload.type === 'enter') {
        dragSession++;
        entered = { target, paths: [...payload.paths] };
      }

      const session = dragSession;
      const fallback = entered?.target === target ? entered.paths : [];
      if (payload.type === 'drop') entered = null;
      const point = payload.clientPosition
        ?? physicalDropClientPoint(payload.position, await options.getScaleFactor());
      if (disposed || session !== dragSession) return;
      if (payload.type !== 'drop' && generation !== hoverGeneration) return;

      const hit = dropTarget.hitAt(target, point);
      if (generation === hoverGeneration) options.onDragOver?.(payload.type !== 'drop' && hit !== null);
      if (payload.type !== 'drop' || !hit) return;
      const paths = payload.paths.length ? payload.paths : fallback;
      if (!paths.length) return;

      const signature = paths.join('\0');
      const now = options.now?.() ?? Date.now();
      if (lastDrop && lastDrop.signature === signature && now - lastDrop.at < DROP_DEDUPE_MS) return;
      lastDrop = { signature, at: now };
      await options.onDropPaths(paths);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      dropTarget.unregister();
      clear();
    },
  };
}

export interface UseLocalFileDropOptions {
  targetRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  onDragOver?: (isOver: boolean) => void;
  onDropPaths: (paths: string[]) => void | Promise<void>;
}

export function useLocalFileDrop({
  targetRef,
  enabled = true,
  onDragOver,
  onDropPaths,
}: UseLocalFileDropOptions): void {
  const onDragOverRef = useRef(onDragOver);
  const onDropPathsRef = useRef(onDropPaths);
  onDragOverRef.current = onDragOver;
  onDropPathsRef.current = onDropPaths;

  useLayoutEffect(() => {
    if (!enabled || !isDesktopHostRuntime()) return;

    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let hostScaleFactor: () => Promise<number>;
    const controller = createLocalFileDropController({
      getTarget: () => targetRef.current,
      getScaleFactor: () => hostScaleFactor(),
      isEnabled: () => enabled,
      onDragOver: (isOver) => onDragOverRef.current?.(isOver),
      onDropPaths: (paths) => onDropPathsRef.current(paths),
    });

    const setup = async () => {
      try {
        const { subscribeDesktopFileDrop } = await import('@/infrastructure/desktop-host');
        if (cancelled) return;

        const subscription = await subscribeDesktopFileDrop((payload, getScaleFactor) => {
          hostScaleFactor = getScaleFactor;
          return controller.handle(payload).catch((error) => {
            log.warn('Failed to handle local file drag-drop event', error);
          });
        });
        unlisten = subscription.unlisten;
        if (cancelled) unlisten();
      } catch (error) {
        controller.dispose();
        log.warn('Local file drag-drop listener not available', error);
      }
    };

    void setup();
    return () => {
      cancelled = true;
      controller.dispose();
      unlisten?.();
    };
  }, [enabled, targetRef]);
}
